import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readTracerAdoptionContract } from "../doctor/doctor";
import type { CommandResult, DoctorFinding } from "../doctor/doctor";
import {
  GATE_LABELS,
  applySetup,
  expectedLabels,
  isTargetFinding,
  renderAgentsBlock,
  renderCiWorkflow,
  renderTriageLabelsDoc,
  renderWorkflowBlock,
} from "./setup-tracer";

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CONTRACT = readTracerAdoptionContract(SOURCE_ROOT).contract!;
const CANONICAL_LABELS = CONTRACT.labels.map(({ actual }) => actual);
const ALL_LABELS = [...new Set([...CANONICAL_LABELS, ...GATE_LABELS.map(({ name }) => name)])];
const sandboxDirs: string[] = [];

function sandbox(prefix = "setup-tracer-"): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  sandboxDirs.push(directory);
  return directory;
}

afterEach(() => {
  while (sandboxDirs.length > 0) {
    rmSync(sandboxDirs.pop()!, { recursive: true, force: true });
  }
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeExecutable(path: string, content: string): void {
  write(path, content);
  chmodSync(path, 0o755);
}

function makeTarget(): string {
  return sandbox("setup-tracer-target-");
}

function makeHome(): string {
  const directory = sandbox("setup-tracer-home-");
  mkdirSync(join(directory, ".agents/skills"), { recursive: true });
  return directory;
}

type CreateResponse = {
  name: string;
  status: number;
  stdout?: string;
  stderr: string;
  addLabel?: boolean;
};

type FakeState = {
  labels: Set<string>;
  createCalls: string[];
  labelListLimits?: string[];
  gitStatus?: number;
  failCreate?: string;
  silentCreate?: string;
  createResponse?: CreateResponse;
};

function makeFakeCommands(state: FakeState, targetRoot: string): (command: string, args: string[]) => CommandResult {
  return (command, args) => {
    if (command === "git") {
      if (args[2] === "rev-parse" && args[3] === "--show-toplevel") {
        return { status: 0, stdout: `${targetRoot}\n`, stderr: "" };
      }
      if (args[2] === "config" && args[3] === "--get") {
        if (state.gitStatus !== undefined && state.gitStatus !== 0) {
          return { status: state.gitStatus, stdout: "", stderr: "no origin" };
        }
        return { status: 0, stdout: "git@github.com:acme/example.git\n", stderr: "" };
      }
      throw new Error(`unexpected git command: ${args.join(" ")}`);
    }

    if (command === "gh") {
      const repoIndex = args.indexOf("--repo");
      const repoArg = repoIndex === -1 ? "" : args[repoIndex + 1];
      if (!/^github\.com\/[^/\s]+\/[^/\s]+$/.test(repoArg ?? "")) {
        throw new Error(`bare --repo ${repoArg} resolved through Enterprise host enterprise.invalid`);
      }
      if (args[0] === "label" && args[1] === "list") {
        const limitIndex = args.indexOf("--limit");
        if (limitIndex !== -1) state.labelListLimits?.push(args[limitIndex + 1] ?? "");
        return { status: 0, stdout: JSON.stringify([...state.labels].map((name) => ({ name }))), stderr: "" };
      }
      if (args[0] === "label" && args[1] === "create") {
        const name = args[2];
        state.createCalls.push(name);
        if (state.createResponse?.name === name) {
          if (state.createResponse.addLabel) state.labels.add(name);
          return {
            status: state.createResponse.status,
            stdout: state.createResponse.stdout ?? "",
            stderr: state.createResponse.stderr,
          };
        }
        if (state.silentCreate === name) {
          return { status: 0, stdout: "", stderr: "" };
        }
        if (state.failCreate === name) {
          return { status: 1, stdout: "", stderr: "HTTP 403: Resource not accessible by integration" };
        }
        state.labels.add(name);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "list") {
        return { status: 0, stdout: "[]", stderr: "" };
      }
    }

    throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
  };
}

function doctorJson(targetRoot: string, findings: DoctorFinding[] = []): string {
  return JSON.stringify({
    repoRoot: SOURCE_ROOT,
    repoRoots: [SOURCE_ROOT, targetRoot],
    findings,
    summary: {
      errors: findings.filter(({ severity }) => severity === "error").length,
      warnings: findings.filter(({ severity }) => severity === "warning").length,
    },
  });
}

function cleanDoctor(targetRoot: string) {
  return () => ({ status: 0, stdout: doctorJson(targetRoot), stderr: "" });
}

function runGit(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
}

function initGitRepo(directory: string, remote = "git@github.com:acme/nested.git"): void {
  mkdirSync(directory, { recursive: true });
  runGit(directory, ["init"]);
  runGit(directory, ["config", "user.email", "test@example.com"]);
  runGit(directory, ["config", "user.name", "Test User"]);
  runGit(directory, ["remote", "add", "origin", remote]);
}

function realGitRunCommand(state: FakeState, targetRoot: string): (command: string, args: string[]) => CommandResult {
  const fake = makeFakeCommands(state, targetRoot);
  return (command, args) => {
    if (command === "git") {
      const result = spawnSync("git", args, { encoding: "utf8" });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    }
    return fake(command, args);
  };
}

function options(targetRoot: string, state: FakeState, overrides: Record<string, unknown> = {}) {
  return {
    targetRoot,
    sourceRoot: SOURCE_ROOT,
    home: makeHome(),
    runCommand: makeFakeCommands(state, targetRoot),
    runDoctor: cleanDoctor(targetRoot),
    ...overrides,
  };
}

function newState(): FakeState {
  return { labels: new Set<string>(), createCalls: [] };
}

function readTarget(targetRoot: string, relativePath: string): string {
  return readFileSync(join(targetRoot, relativePath), "utf8");
}

describe("setup-tracer apply", () => {
  test("clean apply creates the contract, pointers, triage doc, CI workflow, labels, and doctor proof", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "docs/agents/issue-tracker.md"), "# Issue tracker\n\nUse `gh issue create` to file work.\n");
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.summary.changes).toBeGreaterThan(0);
    expect(report.doctor?.targetFindings).toEqual([]);

    expect(readTarget(targetRoot, "tracer-adoption:v1")).toBe(readFileSync(join(SOURCE_ROOT, "tracer-adoption:v1"), "utf8"));

    const agents = readTarget(targetRoot, "AGENTS.md");
    expect(agents).toContain("Label authority: tracer-adoption:v1");
    expect(agents.toLowerCase()).not.toContain("best practice");
    expect(agents.toLowerCase()).not.toContain("directory structure");
    expect(agents.toLowerCase()).not.toContain("dependencies");

    expect(readTarget(targetRoot, "WORKFLOW.md")).toContain("setup-matt-pocock-skills");

    const triage = readTarget(targetRoot, "docs/agents/triage-labels.md");
    for (const label of ALL_LABELS) expect(triage).toContain(label);

    expect(existsSync(join(targetRoot, ".github/workflows/tracer-adoption.yml"))).toBe(true);
    expect(state.createCalls.sort()).toEqual([...ALL_LABELS].sort());
    expect(report.actions.filter(({ kind }) => kind === "create").length).toBeGreaterThanOrEqual(6);
  });

  test("a second apply is a no-op", () => {
    const targetRoot = makeTarget();
    const state = newState();
    applySetup(options(targetRoot, state));

    state.createCalls = [];
    const writes: string[] = [];
    const report = applySetup(options(targetRoot, state, {
      writeFile: (path: string, content: string) => {
        writes.push(path);
        write(path, content);
      },
    }));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.changes).toBe(0);
    expect(state.createCalls).toEqual([]);
    expect(writes).toEqual([]);
    expect(report.actions.every(({ kind }) => kind === "unchanged" || kind === "skip")).toBe(true);
  });

  test("a rerun fills only missing files and labels", () => {
    const targetRoot = makeTarget();
    const state = newState();
    applySetup(options(targetRoot, state));

    rmSync(join(targetRoot, "WORKFLOW.md"));
    state.labels.delete("gate:blocked");
    state.createCalls = [];

    const writes: string[] = [];
    const report = applySetup(options(targetRoot, state, {
      writeFile: (path: string, content: string) => {
        writes.push(path);
        write(path, content);
      },
    }));

    expect(report.summary.errors).toBe(0);
    expect(state.createCalls).toEqual(["gate:blocked"]);
    expect(writes).toEqual([join(targetRoot, "WORKFLOW.md")]);
    expect(report.summary.changes).toBe(2);
  });

  test("a different existing contract fails closed without writes", () => {
    const targetRoot = makeTarget();
    const sourceContract = JSON.parse(readFileSync(join(SOURCE_ROOT, "tracer-adoption:v1"), "utf8")) as {
      labels: Array<{ actual: string }>;
    };
    write(join(targetRoot, "tracer-adoption:v1"), JSON.stringify({
      ...sourceContract,
      labels: sourceContract.labels.filter(({ actual }) => actual !== "wontfix"),
    }, null, 2));

    const state = newState();
    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:contract" && observed.includes("differs"))).toBe(true);
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(false);
    expect(state.createCalls).toEqual([]);
  });

  test("a conflicting AGENTS.md pointer fails closed without writes", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "AGENTS.md"), "# AGENTS\n\nLabel authority: tracer-adoption:v2\n");

    const state = newState();
    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:agents")).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
    expect(state.createCalls).toEqual([]);
  });

  test("a conflicting WORKFLOW.md pointer fails closed without writes", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "WORKFLOW.md"), "# Workflow\n\nsetup-project-cockpit\n");

    const state = newState();
    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:workflow")).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
    expect(state.createCalls).toEqual([]);
  });

  test("WORKFLOW.md text mentioning setup-* outside a standalone pointer line does not conflict", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "WORKFLOW.md"), [
      "# Workflow",
      "",
      "uses: actions/setup-node@v4",
      "Adopted with setup-tracer and setup-matt-pocock-skills.",
      "Run `setup-tracer` from the command line.",
      "",
    ].join("\n"));

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:workflow")).toBe(false);
    const workflow = readTarget(targetRoot, "WORKFLOW.md");
    expect(workflow).toContain("<!-- setup-tracer:workflow:begin -->");
    expect(workflow).toContain("setup-matt-pocock-skills");
  });

  test("a standalone different setup-* pointer line with surrounding whitespace still conflicts", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "WORKFLOW.md"), "# Workflow\n\n  setup-tracer  \n");

    const state = newState();
    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:workflow" && observed.includes("setup-tracer"))).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
    expect(state.createCalls).toEqual([]);
  });

  test("a missing GitHub origin fails closed before any write", () => {
    const targetRoot = makeTarget();
    const state = { ...newState(), gitStatus: 1 };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBe(1);
    expect(report.findings[0]?.component).toBe("setup-tracer:origin");
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(false);
  });

  test("a label create failure reports the error and leaves files unwritten", () => {
    const targetRoot = makeTarget();
    const state = { ...newState(), failCreate: "needs-triage" };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:labels")).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
  });

  test("a plain HTTP 422 label create failure is reported instead of treated as success", () => {
    const targetRoot = makeTarget();
    const state = {
      ...newState(),
      createResponse: {
        name: "needs-triage",
        status: 1,
        stderr: "HTTP 422: Validation Failed (https://api.github.com/repos/acme/example/labels)\n",
      },
    };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:labels" && observed.includes("HTTP 422"))).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
    expect(state.createCalls).toEqual(["needs-triage"]);
  });

  test("an already_exists label create error is accepted when the label is present on relist", () => {
    const targetRoot = makeTarget();
    const state = {
      ...newState(),
      createResponse: {
        name: "needs-triage",
        status: 1,
        stderr: "HTTP 422: Validation Failed (https://api.github.com/repos/acme/example/labels)\nalready_exists: Label already exists\n",
        addLabel: true,
      },
    };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBe(0);
    expect(report.actions.find(({ target }) => target === "label:needs-triage")?.detail).toBe("created label");
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(true);
  });

  test("after creating labels a relist detects a label that is still missing", () => {
    const targetRoot = makeTarget();
    const state = { ...newState(), silentCreate: "needs-triage" };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:labels" && observed.includes("needs-triage"))).toBe(true);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
  });

  test("label listing uses a limit above 100 in apply and the generated CI workflow", () => {
    const targetRoot = makeTarget();
    const state = { ...newState(), labelListLimits: [] as string[] };

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBe(0);
    expect(state.labelListLimits.length).toBeGreaterThanOrEqual(2);
    for (const limit of state.labelListLimits) expect(Number(limit)).toBeGreaterThan(100);

    const workflow = renderCiWorkflow();
    const match = workflow.match(/gh label list[^\n]*--limit (\d+)/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(100);
  });

  test("target-scoped doctor findings fail the run after apply", () => {
    const targetRoot = makeTarget();
    const state = newState();
    const targetFinding: DoctorFinding = {
      component: `repo-contract:${basename(targetRoot)}`,
      expected: "AGENTS.md points to tracer-adoption:v1",
      observed: "fail: missing AGENTS.md",
      severity: "error",
      action: "Restore the AGENTS.md label contract pointer.",
    };

    const report = applySetup(options(targetRoot, state, {
      runDoctor: () => ({ status: 1, stdout: doctorJson(targetRoot, [targetFinding]), stderr: "" }),
    }));

    expect(report.summary.errors).toBe(1);
    expect(report.doctor?.targetFindings).toEqual([targetFinding]);
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(true);
  });

  test("dry-run plans changes without writing files or creating labels", () => {
    const targetRoot = makeTarget();
    const state = newState();
    const writes: string[] = [];

    const report = applySetup(options(targetRoot, state, {
      dryRun: true,
      writeFile: (path: string, content: string) => {
        writes.push(path);
        write(path, content);
      },
    }));

    expect(report.dryRun).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.changes).toBeGreaterThan(0);
    expect(report.doctor).toBeNull();
    expect(writes).toEqual([]);
    expect(state.createCalls).toEqual([]);
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(false);
  });
});

describe("setup-tracer target root", () => {
  test("a nested directory inside a real Git repository fails before writes or labels", () => {
    const repoRoot = makeTarget();
    initGitRepo(repoRoot);
    const nested = join(repoRoot, "packages/app");
    mkdirSync(nested, { recursive: true });
    const state = { ...newState(), labelListLimits: [] as string[] };

    const report = applySetup(options(nested, state, {
      runCommand: realGitRunCommand(state, nested),
    }));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:target" && observed.includes("worktree root"))).toBe(true);
    expect(existsSync(join(repoRoot, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(nested, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(repoRoot, "tracer-adoption:v1"))).toBe(false);
    expect(state.createCalls).toEqual([]);
    expect(state.labelListLimits).toEqual([]);
  });

  test("a bare Git repository target fails before writes or labels", () => {
    const bareRoot = makeTarget();
    mkdirSync(bareRoot, { recursive: true });
    runGit(bareRoot, ["init", "--bare"]);
    runGit(bareRoot, ["remote", "add", "origin", "git@github.com:acme/bare.git"]);
    const state = { ...newState(), labelListLimits: [] as string[] };

    const report = applySetup(options(bareRoot, state, {
      runCommand: realGitRunCommand(state, bareRoot),
    }));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:target")).toBe(true);
    expect(existsSync(join(bareRoot, "AGENTS.md"))).toBe(false);
    expect(state.createCalls).toEqual([]);
    expect(state.labelListLimits).toEqual([]);
  });

  test("a linked Git worktree is accepted and writes only inside that worktree", () => {
    const mainRoot = makeTarget();
    initGitRepo(mainRoot, "git@github.com:acme/linked.git");
    write(join(mainRoot, "README.md"), "# Main\n");
    runGit(mainRoot, ["add", "README.md"]);
    runGit(mainRoot, ["commit", "-m", "initial"]);
    const linkedRoot = join(sandbox("setup-tracer-linked-"), "worktree");
    runGit(mainRoot, ["worktree", "add", "-b", "linked-worktree", linkedRoot]);
    const state = newState();

    const report = applySetup(options(linkedRoot, state, {
      runCommand: realGitRunCommand(state, linkedRoot),
    }));

    expect(report.summary.errors).toBe(0);
    expect(report.repoSlug).toBe("acme/linked");
    expect(existsSync(join(linkedRoot, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(linkedRoot, "tracer-adoption:v1"))).toBe(true);
    expect(existsSync(join(mainRoot, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(mainRoot, "tracer-adoption:v1"))).toBe(false);
  });
});

describe("setup-tracer Wayfinding and CI", () => {
  test("an existing current Wayfinding operations section is left unchanged", () => {
    const targetRoot = makeTarget();
    const current = readFileSync(join(SOURCE_ROOT, "skills/setup-tracer/references/wayfinding-operations.md"), "utf8");
    write(
      join(targetRoot, "docs/agents/issue-tracker.md"),
      `# Issue tracker\n\nUse \`gh issue create\`.\n\n${current}`,
    );

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.actions.find(({ target }) => target === "docs/agents/issue-tracker.md")?.kind).toBe("unchanged");
  });

  test("an outdated Wayfinding operations section is reported instead of being treated as current", () => {
    const targetRoot = makeTarget();
    write(
      join(targetRoot, "docs/agents/issue-tracker.md"),
      "# Issue tracker\n\nUse `gh issue create`.\n\n## Wayfinding operations\n\n- **Map**: an old note.\n",
    );

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    const finding = report.findings.find(({ component }) => component === "setup-tracer:wayfinding");
    expect(finding?.observed).toContain("outdated");
    expect(readTarget(targetRoot, "docs/agents/issue-tracker.md")).toContain("an old note");
  });

  test("a missing tracker doc is reported without failing the run", () => {
    const targetRoot = makeTarget();

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    const finding = report.findings.find(({ component }) => component === "setup-tracer:wayfinding");
    expect(finding?.severity).toBe("warning");
    expect(finding?.action).toContain("setup-matt-pocock-skills");
  });

  test("a GitHub tracker doc gets the current Wayfinding operations section appended", () => {
    const targetRoot = makeTarget();
    const trackerPath = join(targetRoot, "docs/agents/issue-tracker.md");
    write(trackerPath, "# Issue tracker\n\nUse `gh issue create` to file work.\n");

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    const tracker = readTarget(targetRoot, "docs/agents/issue-tracker.md");
    expect(tracker).toContain("## Wayfinding operations");
    expect(tracker).toContain("wayfinder:map");
    expect(report.actions.find(({ target }) => target === "docs/agents/issue-tracker.md")?.kind).toBe("update");
  });

  test("a non-GitHub tracker doc reports the missing section instead of guessing", () => {
    const targetRoot = makeTarget();
    const trackerPath = join(targetRoot, "docs/agents/issue-tracker.md");
    write(trackerPath, "# Issue tracker\n\nLocal markdown files under `.scratch/`.\n");

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    expect(readTarget(targetRoot, "docs/agents/issue-tracker.md")).not.toContain("## Wayfinding operations");
  });

  test("an existing CI workflow prevents the minimal adoption workflow from being added", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, ".github/workflows/ci.yml"), "name: CI\n");

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(existsSync(join(targetRoot, ".github/workflows/tracer-adoption.yml"))).toBe(false);
    expect(report.actions.find(({ target }) => target === ".github/workflows/tracer-adoption.yml")?.kind).toBe("skip");
  });

  test("the generated CI workflow carries the setup-tracer ownership marker", () => {
    expect(renderCiWorkflow().split("\n")[0]).toBe("# setup-tracer:managed-workflow");
  });

  test("an existing tracer-adoption.yml without the ownership marker is preserved and reported as an existing workflow", () => {
    const targetRoot = makeTarget();
    const custom = "name: Custom adoption\non: push\njobs:\n  custom:\n    runs-on: ubuntu-latest\n    steps: []\n";
    const workflowPath = join(targetRoot, ".github/workflows/tracer-adoption.yml");
    write(workflowPath, custom);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(readTarget(targetRoot, ".github/workflows/tracer-adoption.yml")).toBe(custom);
    const action = report.actions.find(({ target }) => target === ".github/workflows/tracer-adoption.yml");
    expect(action?.kind).toBe("skip");
    expect(action?.detail).toContain("existing workflow");
  });

  test("an owned generated CI workflow is refreshed when its content is stale", () => {
    const targetRoot = makeTarget();
    const generated = renderCiWorkflow();
    const workflowPath = join(targetRoot, ".github/workflows/tracer-adoption.yml");
    write(workflowPath, `${generated}\n# stale\n`);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(readTarget(targetRoot, ".github/workflows/tracer-adoption.yml")).toBe(generated);
    expect(report.actions.find(({ target }) => target === ".github/workflows/tracer-adoption.yml")?.kind).toBe("update");
  });
});

describe("setup-tracer triage label mapping", () => {
  test("a wrong canonical/actual pair is preserved and reported as a conflict", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const wrong = generated.replace("| `bug` | `bug` |", "| `bug` | `needs-info` |");
    expect(wrong).not.toBe(generated);
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:triage-labels" && observed.includes("bug=bug"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
    expect(report.actions.find(({ target }) => target === "docs/agents/triage-labels.md")?.kind).toBe("conflict");
  });

  test("a gate label mentioned only in prose does not satisfy the gate table row", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const withoutRow = generated
      .split("\n")
      .filter((line) => !line.startsWith("| `gate:blocked` |"))
      .join("\n");
    const wrong = `${withoutRow}\nProse mention of gate:blocked outside the table.\n`;
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:triage-labels" && observed.includes("gate:blocked"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
    expect(report.actions.find(({ target }) => target === "docs/agents/triage-labels.md")?.kind).toBe("conflict");
  });

  test("a gate label row with the wrong meaning is preserved and reported as a conflict", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const blockedRow = generated.split("\n").find((line) => line.startsWith("| `gate:blocked` |"));
    expect(blockedRow).toBeDefined();
    const wrong = generated.replace(blockedRow!, "| `gate:blocked` | Wrong meaning |");
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:triage-labels" && observed.includes("gate:blocked"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
    expect(report.actions.find(({ target }) => target === "docs/agents/triage-labels.md")?.kind).toBe("conflict");
  });

  test("duplicate canonical label rows that disagree are preserved and reported as a conflict", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const wrong = `${generated}| \`bug\` | \`needs-info\` | Contradictory mapping |\n`;
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:triage-labels" && observed.includes("bug"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
    expect(report.actions.find(({ target }) => target === "docs/agents/triage-labels.md")?.kind).toBe("conflict");
  });

  test("duplicate gate label rows that disagree are preserved and reported as a conflict", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const wrong = `${generated}| \`gate:ready\` | Wrong meaning |\n`;
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:triage-labels" && observed.includes("gate:ready"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
    expect(report.actions.find(({ target }) => target === "docs/agents/triage-labels.md")?.kind).toBe("conflict");
  });
});

describe("setup-tracer adversarial regressions", () => {
  test("a symlinked managed file is rejected without modifying the external file or labels", () => {
    const targetRoot = makeTarget();
    const externalDir = sandbox("setup-tracer-external-");
    const externalFile = join(externalDir, "agents.md");
    write(externalFile, "# External user file\n");
    symlinkSync(externalFile, join(targetRoot, "AGENTS.md"));
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:paths")).toBe(true);
    expect(readFileSync(externalFile, "utf8")).toBe("# External user file\n");
    expect(state.createCalls).toEqual([]);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
  });

  test("a hard-linked managed file is rejected without modifying the shared inode", () => {
    const targetRoot = makeTarget();
    const externalDir = sandbox("setup-tracer-external-");
    const externalFile = join(externalDir, "agents.md");
    write(externalFile, "# External user file\n");
    linkSync(externalFile, join(targetRoot, "AGENTS.md"));
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:paths")).toBe(true);
    expect(readFileSync(externalFile, "utf8")).toBe("# External user file\n");
    expect(state.createCalls).toEqual([]);
  });

  test("a symlinked parent directory is rejected without creating files outside the target", () => {
    const targetRoot = makeTarget();
    const externalDocs = sandbox("setup-tracer-external-docs-");
    symlinkSync(externalDocs, join(targetRoot, "docs"), "dir");
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:paths")).toBe(true);
    expect(existsSync(join(externalDocs, "agents/triage-labels.md"))).toBe(false);
    expect(state.createCalls).toEqual([]);
  });

  test("a non-GitHub origin host fails closed before writes or labels", () => {
    for (const origin of [
      "https://evil.example/github.com/victim/repo.git",
      "https://notgithub.com/victim/repo.git",
    ]) {
      const repoRoot = makeTarget();
      initGitRepo(repoRoot, origin);
      const state = newState();

      const report = applySetup(options(repoRoot, state, {
        runCommand: realGitRunCommand(state, repoRoot),
      }));

      expect(report.summary.errors).toBeGreaterThan(0);
      expect(report.findings.some(({ component }) => component === "setup-tracer:origin")).toBe(true);
      expect(existsSync(join(repoRoot, "AGENTS.md"))).toBe(false);
      expect(state.createCalls).toEqual([]);
    }
  });

  test("GIT_DIR and GIT_WORK_TREE environment variables cannot bypass target validation", () => {
    const otherRepo = makeTarget();
    initGitRepo(otherRepo, "git@github.com:acme/other.git");
    const targetRoot = makeTarget();
    const stubBin = sandbox("setup-tracer-stub-");
    const logFile = join(stubBin, "gh.log");
    writeExecutable(
      join(stubBin, "gh"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
if [ "$1" = "label" ] && [ "$2" = "list" ]; then printf '[]\\n'; exit 0; fi
exit 0
`,
    );

    const result = spawnSync(
      "bun",
      [join(SOURCE_ROOT, "tooling/setup-tracer/setup-tracer.ts"), "--repo-root", targetRoot, "--source-root", SOURCE_ROOT, "--home", makeHome(), "--json"],
      {
        cwd: SOURCE_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          GIT_DIR: join(otherRepo, ".git"),
          GIT_WORK_TREE: targetRoot,
        },
      },
    );

    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as { findings: DoctorFinding[] };
    expect(report.findings.some(({ component }) => component === "setup-tracer:target")).toBe(true);
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(false);
    expect(existsSync(logFile)).toBe(false);
  });

  test("a canonical AGENTS pointer does not hide a conflicting v2 pointer", () => {
    const targetRoot = makeTarget();
    const content = "# AGENTS\n\nLabel authority: tracer-adoption:v1\nLabel authority: tracer-adoption:v2\n";
    write(join(targetRoot, "AGENTS.md"), content);
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:agents")).toBe(true);
    expect(readTarget(targetRoot, "AGENTS.md")).toBe(content);
    expect(state.createCalls).toEqual([]);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
  });

  test("a canonical WORKFLOW pointer does not hide a conflicting standalone setup-* pointer", () => {
    const targetRoot = makeTarget();
    const content = "# Workflow\n\nsetup-matt-pocock-skills\nsetup-project-cockpit\n";
    write(join(targetRoot, "WORKFLOW.md"), content);
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:workflow")).toBe(true);
    expect(readTarget(targetRoot, "WORKFLOW.md")).toBe(content);
    expect(state.createCalls).toEqual([]);
    expect(existsSync(join(targetRoot, "tracer-adoption:v1"))).toBe(false);
  });

  test("mapping rows inside fenced code blocks do not satisfy the triage doc", () => {
    const targetRoot = makeTarget();
    const generated = renderTriageLabelsDoc(CONTRACT);
    const withoutRows = generated
      .split("\n")
      .filter((line) => !line.startsWith("| `bug` |") && !line.startsWith("| `gate:blocked` |"))
      .join("\n");
    const wrong = `${withoutRows}\n\`\`\`\n| \`bug\` | \`bug\` | Something isn't working |\n| \`gate:blocked\` | Trusted current-head blocked verdict |\n\`\`\`\n`;
    write(join(targetRoot, "docs/agents/triage-labels.md"), wrong);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:triage-labels")).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/triage-labels.md")).toBe(wrong);
  });

  test("an inline generated-marker mention is a conflict and does not splice user content", () => {
    const targetRoot = makeTarget();
    const content = [
      "# AGENTS",
      "",
      "This document explains the marker <!-- setup-tracer:agents:begin --> and must keep this text.",
      "Important user notes between the markers.",
      "<!-- setup-tracer:agents:end -->",
      "",
    ].join("\n");
    write(join(targetRoot, "AGENTS.md"), content);
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:agents")).toBe(true);
    expect(readTarget(targetRoot, "AGENTS.md")).toBe(content);
    expect(state.createCalls).toEqual([]);
  });

  test("a stale generated AGENTS block is refreshed with the current links", () => {
    const targetRoot = makeTarget();
    write(
      join(targetRoot, "AGENTS.md"),
      "# AGENTS\n\n<!-- setup-tracer:agents:begin -->\n## Tracer workflow\n\nLabel authority: tracer-adoption:v1\n<!-- setup-tracer:agents:end -->\n",
    );

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    const agents = readTarget(targetRoot, "AGENTS.md");
    expect(agents).toContain("Workflow contract: `WORKFLOW.md`.");
    expect(agents).toContain("Triage labels: `docs/agents/triage-labels.md`.");
    expect(report.actions.find(({ target }) => target === "AGENTS.md")?.kind).toBe("update");
  });

  test("a bare AGENTS pointer line gets the generated block and links added", () => {
    const targetRoot = makeTarget();
    write(join(targetRoot, "AGENTS.md"), "# AGENTS\n\nLabel authority: tracer-adoption:v1\n");

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.actions.find(({ target }) => target === "AGENTS.md")?.kind).toBe("update");
    const agents = readTarget(targetRoot, "AGENTS.md");
    expect(agents).toContain("<!-- setup-tracer:agents:begin -->");
    expect(agents).toContain("Workflow contract: `WORKFLOW.md`.");
  });

  test("duplicate generated marker blocks are a conflict and preserve the file", () => {
    const targetRoot = makeTarget();
    const block = "<!-- setup-tracer:agents:begin -->\n## Tracer workflow\n\nLabel authority: tracer-adoption:v1\n<!-- setup-tracer:agents:end -->";
    const content = `# AGENTS\n\n${block}\n\n${block}\n`;
    write(join(targetRoot, "AGENTS.md"), content);
    const state = newState();

    const report = applySetup(options(targetRoot, state));

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.findings.some(({ component }) => component === "setup-tracer:agents")).toBe(true);
    expect(readTarget(targetRoot, "AGENTS.md")).toBe(content);
    expect(state.createCalls).toEqual([]);
  });

  test("a custom workflow with the ownership marker outside the first line is preserved", () => {
    const targetRoot = makeTarget();
    const custom = "name: Custom\non: push\njobs:\n  custom:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo keep-me\n# setup-tracer:managed-workflow\n";
    write(join(targetRoot, ".github/workflows/tracer-adoption.yml"), custom);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(readTarget(targetRoot, ".github/workflows/tracer-adoption.yml")).toBe(custom);
    const action = report.actions.find(({ target }) => target === ".github/workflows/tracer-adoption.yml");
    expect(action?.kind).toBe("skip");
    expect(action?.detail).toContain("existing workflow");
  });

  test("a tracker doc that negates GitHub is not treated as GitHub-based", () => {
    const targetRoot = makeTarget();
    const content = "# Issue tracker\n\nWe do not use GitHub. Track work in local files under `.scratch/`.\n";
    write(join(targetRoot, "docs/agents/issue-tracker.md"), content);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    expect(readTarget(targetRoot, "docs/agents/issue-tracker.md")).toBe(content);
    expect(report.actions.find(({ target }) => target === "docs/agents/issue-tracker.md")?.kind).toBe("skip");
  });

  test("the current Wayfinding section inside a code block does not hide an outdated section", () => {
    const targetRoot = makeTarget();
    const reference = readFileSync(join(SOURCE_ROOT, "skills/setup-tracer/references/wayfinding-operations.md"), "utf8");
    const currentSection = reference
      .trim()
      .split(/\r?\n/)
      .filter((line) => !line.startsWith("<!--"))
      .join("\n")
      .trim();
    const content = `# Issue tracker\n\nUse \`gh issue create\`.\n\n## Wayfinding operations\n\n- **Map**: an old note.\n\n\`\`\`\n${currentSection}\n\`\`\`\n`;
    write(join(targetRoot, "docs/agents/issue-tracker.md"), content);

    const report = applySetup(options(targetRoot, newState()));

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    expect(report.findings.some(({ component, observed }) => component === "setup-tracer:wayfinding" && observed.includes("outdated"))).toBe(true);
    expect(readTarget(targetRoot, "docs/agents/issue-tracker.md")).toBe(content);
  });
});

describe("setup-tracer doctor integration", () => {
  test("the real doctor reports a clean target after apply", () => {
    const targetRoot = makeTarget();
    const home = makeHome();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    write(labelsFile, JSON.stringify(ALL_LABELS.map((name) => ({ name }))));

    writeExecutable(join(stubBin, "git"), "#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' 'git@github.com:acme/example.git'\n");
    writeExecutable(
      join(stubBin, "gh"),
      `#!/usr/bin/env bash
set -euo pipefail
repo=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--repo" ]; then repo="$arg"; fi
  previous="$arg"
done
if [[ "$repo" != github.com/* ]]; then
  printf '%s\\n' "bare --repo $repo resolved through Enterprise host enterprise.invalid" >&2
  exit 1
fi
if [ "$1" = "pr" ]; then
  printf '%s\\n' '[]'
else
  cat ${JSON.stringify(labelsFile)}
fi
`,
    );

    const runDoctor = () => {
      const result = spawnSync(
        "bun",
        [join(SOURCE_ROOT, "tooling/doctor/doctor.ts"), "--json", "--repo-root", targetRoot, "--home", home],
        {
          cwd: SOURCE_ROOT,
          encoding: "utf8",
          env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
        },
      );
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    };

    const report = applySetup({
      targetRoot,
      sourceRoot: SOURCE_ROOT,
      home,
      runCommand: makeFakeCommands(newState(), targetRoot),
      runDoctor,
    });

    expect(report.summary.errors).toBe(0);
    expect(report.doctor?.targetFindings).toEqual([]);
    expect(report.doctor?.ignoredSourceFindings).toBeGreaterThan(0);
  });

  test("setup plus the real doctor handles more than 100 labels with a limit-honoring stub", () => {
    const targetRoot = makeTarget();
    const home = makeHome();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    const filler = Array.from({ length: 150 }, (_, index) => ({ name: `filler-${index}` }));
    write(labelsFile, JSON.stringify([...filler, ...ALL_LABELS.map((name) => ({ name }))]));

    writeExecutable(join(stubBin, "git"), "#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' 'git@github.com:acme/example.git'\n");
    writeExecutable(
      join(stubBin, "gh"),
      [
        "#!/usr/bin/env bun",
        'import { readFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'const repoArg = args[args.indexOf("--repo") + 1] ?? "";',
        'if (!/^github\\.com\\/[^/\\s]+\\/[^/\\s]+$/.test(repoArg)) { process.stderr.write(`bare --repo ${repoArg} resolved through Enterprise host enterprise.invalid\\n`); process.exit(1); }',
        'if (args[0] === "pr") { process.stdout.write("[]\\n"); process.exit(0); }',
        'if (args[0] === "label" && args[1] === "list") {',
        '  const limitIndex = args.indexOf("--limit");',
        "  const limit = limitIndex === -1 ? 30 : Number(args[limitIndex + 1]);",
        `  const labels = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, "utf8"));`,
        "  process.stdout.write(`${JSON.stringify(labels.slice(0, limit))}\\n`);",
        "  process.exit(0);",
        "}",
        'process.stderr.write(`unexpected gh args: ${args.join(" ")}\\n`);',
        "process.exit(1);",
        "",
      ].join("\n"),
    );

    const runDoctor = () => {
      const result = spawnSync(
        "bun",
        [join(SOURCE_ROOT, "tooling/doctor/doctor.ts"), "--json", "--repo-root", targetRoot, "--home", home],
        {
          cwd: SOURCE_ROOT,
          encoding: "utf8",
          env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
        },
      );
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    };

    const report = applySetup({
      targetRoot,
      sourceRoot: SOURCE_ROOT,
      home,
      runCommand: makeFakeCommands(newState(), targetRoot),
      runDoctor,
    });

    expect(report.summary.errors).toBe(0);
    expect(report.doctor?.targetFindings).toEqual([]);
  });
});

describe("setup-tracer contract", () => {
  test("the skill states the AGENTS.md keep/prune rule and the generated surfaces", () => {
    const skill = readFileSync(join(SOURCE_ROOT, "skills/setup-tracer/SKILL.md"), "utf8");

    expect(skill).toContain("AGENTS.md keep/prune rule");
    expect(skill).toContain("non-discoverable");
    expect(skill).toContain("directory summaries");
    expect(skill).toContain("dependency lists");
    expect(skill).toContain("tooling/doctor");
    expect(skill).toContain("Wayfinding operations");
  });

  test("the generated AGENTS.md block contains only the pointer and doc links", () => {
    const agents = renderAgentsBlock();

    expect(agents).toContain("Label authority: tracer-adoption:v1");
    expect(agents).toContain("WORKFLOW.md");
    expect(agents).toContain("docs/agents/triage-labels.md");
    expect(agents.toLowerCase()).not.toContain("best practice");
    expect(agents.toLowerCase()).not.toContain("directory");
    expect(agents.toLowerCase()).not.toContain("dependencies");
  });

  test("the generated WORKFLOW.md and triage docs carry the canonical contract", () => {
    expect(renderWorkflowBlock()).toContain("setup-matt-pocock-skills");

    const triage = renderTriageLabelsDoc(CONTRACT);
    for (const { canonical, actual } of CONTRACT.labels) {
      expect(triage).toContain(canonical);
      expect(triage).toContain(actual);
    }
    for (const { name } of GATE_LABELS) expect(triage).toContain(name);
  });

  test("the source repository dogfoods the exact pointers the skill writes", () => {
    expect(readFileSync(join(SOURCE_ROOT, "AGENTS.md"), "utf8")).toMatch(/^Label authority:\s*tracer-adoption:v1$/m);
    expect(readFileSync(join(SOURCE_ROOT, "WORKFLOW.md"), "utf8")).toMatch(/^setup-matt-pocock-skills$/m);
  });

  test("the skill is registered in the repository maps", () => {
    expect(readFileSync(join(SOURCE_ROOT, "README.md"), "utf8")).toContain("skills/setup-tracer");
    expect(readFileSync(join(SOURCE_ROOT, "WORKFLOW.md"), "utf8")).toContain("setup-tracer");
    expect(readFileSync(join(SOURCE_ROOT, "docs/architecture/WORKFLOW-STAGE-INVENTORY.md"), "utf8")).toContain("setup-tracer");
  });

  test("the Wayfinding reference contains the current section", () => {
    const reference = readFileSync(join(SOURCE_ROOT, "skills/setup-tracer/references/wayfinding-operations.md"), "utf8");
    expect(reference).toContain("## Wayfinding operations");
    expect(reference).toContain("wayfinder:map");
    expect(reference).toContain("gh issue edit <n> --add-assignee @me");
  });

  test("the canonical and gate label catalogs are complete", () => {
    const specs = expectedLabels(CONTRACT);
    expect(specs.map(({ name }) => name).sort()).toEqual([...ALL_LABELS].sort());
    for (const spec of specs) {
      expect(spec.color).toMatch(/^[0-9a-f]{6}$/);
      expect(spec.description.length).toBeLessThanOrEqual(100);
    }
  });

  test("gate:ready is in the label catalog, triage doc, and generated CI check", () => {
    expect(GATE_LABELS.find(({ name }) => name === "gate:ready")).toBeDefined();
    expect(expectedLabels(CONTRACT).some(({ name }) => name === "gate:ready")).toBe(true);
    expect(renderTriageLabelsDoc(CONTRACT)).toMatch(/^\| `gate:ready` \| .+ \|$/m);
    const workflow = renderCiWorkflow();
    const expectedLine = workflow.split("\n").find((line) => line.includes("jq -r '.labels[].actual'"));
    expect(expectedLine).toBeDefined();
    expect(expectedLine).toContain("gate:ready");
    expect(readFileSync(join(SOURCE_ROOT, "skills/setup-tracer/SKILL.md"), "utf8")).toContain("gate:ready");
  });
});

function writeGhIntegrationStub(stubBin: string, labelsFile: string, logFile: string): void {
  writeExecutable(
    join(stubBin, "gh"),
    [
      "#!/usr/bin/env bun",
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      `const labelsFile = ${JSON.stringify(labelsFile)};`,
      `const logFile = ${JSON.stringify(logFile)};`,
      "if (process.env.GH_HOST || process.env.GH_REPO) {",
      '  process.stderr.write("GH_HOST or GH_REPO leaked into gh invocation\\n");',
      "  process.exit(99);",
      "}",
      "const repoArg = args[args.indexOf(\"--repo\") + 1] ?? \"\";",
      "if (!/^github\\.com\\/[^/\\s]+\\/[^/\\s]+$/.test(repoArg)) {",
      "  writeFileSync(logFile, `enterprise ${args.join(\" \")}\\n`, { flag: \"a\" });",
      "  process.stderr.write(`bare --repo ${repoArg} resolved through Enterprise host enterprise.invalid\\n`);",
      "  process.exit(1);",
      "}",
      "writeFileSync(logFile, `${args.join(\" \")}\\n`, { flag: \"a\" });",
      "const labels = existsSync(labelsFile) ? JSON.parse(readFileSync(labelsFile, \"utf8\")) : [];",
      'if (args[0] === "label" && args[1] === "list") {',
      '  const limitIndex = args.indexOf("--limit");',
      "  const limit = limitIndex === -1 ? 1000 : Number(args[limitIndex + 1]);",
      "  process.stdout.write(`${JSON.stringify(labels.slice(0, limit))}\\n`);",
      "  process.exit(0);",
      "}",
      'if (args[0] === "label" && args[1] === "create") {',
      "  const name = args[2];",
      "  if (!labels.some((label) => label.name === name)) labels.push({ name });",
      "  writeFileSync(labelsFile, JSON.stringify(labels));",
      "  process.exit(0);",
      "}",
      'if (args[0] === "pr" && args[1] === "list") {',
      '  process.stdout.write("[]\\n");',
      "  process.exit(0);",
      "}",
      "process.stderr.write(`unexpected gh args: ${args.join(\" \")}\\n`);",
      "process.exit(1);",
      "",
    ].join("\n"),
  );
}

function integrationEnv(stubBin: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubBin}:${process.env.PATH ?? ""}`,
    ...overrides,
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GH_HOST", "GH_REPO"]) {
    if (!(key in overrides)) delete env[key];
  }
  return env;
}

function makeIsolatedSource(): string {
  const isolated = sandbox("setup-tracer-source-");
  for (const relativePath of [
    "tracer-adoption:v1",
    "tooling/doctor/doctor.ts",
    "tooling/lib/harness-command.ts",
    "tooling/lib/pr-binding.ts",
    "skills/setup-tracer/references/wayfinding-operations.md",
  ]) {
    write(join(isolated, relativePath), readFileSync(join(SOURCE_ROOT, relativePath), "utf8"));
  }
  return isolated;
}

function runSetupCli(
  targetRoot: string,
  home: string,
  stubBin: string,
  overrides: Record<string, string> = {},
  sourceRoot = SOURCE_ROOT,
): { status: number | null; stdout: string; stderr: string; report: { repoSlug: string | null; summary: { errors: number; warnings: number; changes: number }; findings: DoctorFinding[]; doctor: { status: number | null; targetFindings: DoctorFinding[]; ignoredSourceFindings: number; error?: string } | null } | null } {
  const result = spawnSync(
    "bun",
    [join(SOURCE_ROOT, "tooling/setup-tracer/setup-tracer.ts"), "--repo-root", targetRoot, "--source-root", sourceRoot, "--home", home, "--json"],
    {
      cwd: SOURCE_ROOT,
      encoding: "utf8",
      env: integrationEnv(stubBin, overrides),
    },
  );
  let report = null;
  try {
    report = JSON.parse(result.stdout ?? "");
  } catch {
    report = null;
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    report,
  };
}

function runDoctorCli(
  targetRoot: string,
  home: string,
  stubBin: string,
  overrides: Record<string, string> = {},
  sourceRoot = SOURCE_ROOT,
): { status: number | null; findings: DoctorFinding[]; report: { findings: DoctorFinding[] } | null } {
  const result = spawnSync(
    "bun",
    [join(sourceRoot, "tooling/doctor/doctor.ts"), "--json", "--repo-root", targetRoot, "--home", home],
    {
      cwd: sourceRoot,
      encoding: "utf8",
      env: integrationEnv(stubBin, overrides),
    },
  );
  let report = null;
  try {
    report = JSON.parse(result.stdout ?? "");
  } catch {
    report = null;
  }
  return {
    status: result.status,
    findings: report?.findings ?? [],
    report,
  };
}

function readGhLog(logFile: string): string[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
}

describe("setup-tracer origin and environment end-to-end", () => {
  test("conflicting GIT_DIR, GIT_WORK_TREE, GH_HOST, and GH_REPO cannot redirect setup or the real doctor", () => {
    const otherRepo = makeTarget();
    initGitRepo(otherRepo, "git@github.com:acme/other.git");
    const targetRoot = makeTarget();
    initGitRepo(targetRoot, "git@github.com:acme/target.git");
    const home = makeHome();
    const sourceRoot = makeIsolatedSource();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    const logFile = join(stubBin, "gh.log");
    writeGhIntegrationStub(stubBin, labelsFile, logFile);
    const conflictingEnv = {
      GIT_DIR: join(otherRepo, ".git"),
      GIT_WORK_TREE: targetRoot,
      GH_HOST: "evil.example",
      GH_REPO: "acme/other",
    };

    const setupResult = runSetupCli(targetRoot, home, stubBin, conflictingEnv, sourceRoot);
    const setupCalls = readGhLog(logFile);
    const badSetupCalls = setupCalls.filter((line) => !line.includes("--repo github.com/acme/target"));

    expect({
      status: setupResult.status,
      stderr: setupResult.stderr,
      slug: setupResult.report?.repoSlug,
      errors: setupResult.report?.summary.errors,
      targetFindings: setupResult.report?.doctor?.targetFindings ?? [],
      callCount: setupCalls.length,
      badSetupCalls,
    }).toEqual({
      status: 0,
      stderr: "",
      slug: "acme/target",
      errors: 0,
      targetFindings: [],
      callCount: expect.any(Number),
      badSetupCalls: [],
    });
    expect(setupCalls.some((line) => line.startsWith("label create ") && line.includes("--repo github.com/acme/target"))).toBe(true);
    expect(setupCalls.some((line) => line.startsWith("pr list --repo github.com/acme/target"))).toBe(true);

    writeFileSync(logFile, "", "utf8");
    const doctorResult = runDoctorCli(targetRoot, home, stubBin, conflictingEnv, sourceRoot);
    const doctorCalls = readGhLog(logFile);
    const badDoctorCalls = doctorCalls.filter((line) => !line.includes("--repo github.com/acme/target"));

    expect({
      stderr: doctorResult.findings.filter((item) => isTargetFinding(item, targetRoot)),
      callCount: doctorCalls.length,
      badDoctorCalls,
      hasLabelList: doctorCalls.some((line) => line.startsWith("label list --repo github.com/acme/target")),
      hasPrList: doctorCalls.some((line) => line.startsWith("pr list --repo github.com/acme/target")),
      enterpriseCalls: doctorCalls.filter((line) => line.startsWith("enterprise ")),
    }).toEqual({
      stderr: [],
      callCount: expect.any(Number),
      badDoctorCalls: [],
      hasLabelList: true,
      hasPrList: true,
      enterpriseCalls: [],
    });
  });

  test("a sole configured Enterprise host cannot capture bare repo slugs in setup or doctor", () => {
    const repoRoot = makeTarget();
    initGitRepo(repoRoot, "https://github.com/acme/enterprise-target.git");
    const home = makeHome();
    const sourceRoot = makeIsolatedSource();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    const logFile = join(stubBin, "gh.log");
    const ghConfigDir = sandbox("gh-config-");
    write(labelsFile, "[]");
    write(join(ghConfigDir, "hosts.yml"), "enterprise.invalid:\n    oauth_token: fake-token\n    user: fake-user\n");
    writeGhIntegrationStub(stubBin, labelsFile, logFile);
    const env = { GH_CONFIG_DIR: ghConfigDir };

    const setupResult = runSetupCli(repoRoot, home, stubBin, env, sourceRoot);
    const setupCalls = readGhLog(logFile);
    const labelCreate = setupCalls.find((line) => line.startsWith("label create "));

    writeFileSync(logFile, "", "utf8");
    const doctorResult = runDoctorCli(repoRoot, home, stubBin, env, sourceRoot);
    const doctorCalls = readGhLog(logFile);

    expect({
      setupStatus: setupResult.status,
      setupStderr: setupResult.stderr,
      slug: setupResult.report?.repoSlug,
      setupErrors: setupResult.report?.summary.errors,
      setupTargetFindings: setupResult.report?.doctor?.targetFindings ?? [],
      setupBadCalls: setupCalls.filter((line) => !line.includes("--repo github.com/acme/enterprise-target")),
      setupEnterpriseCalls: setupCalls.filter((line) => line.startsWith("enterprise ")),
      labelCreateHasGithubHost: labelCreate?.includes("--repo github.com/acme/enterprise-target") ?? false,
      doctorFindings: doctorResult.findings.filter((item) => isTargetFinding(item, repoRoot)),
      doctorBadCalls: doctorCalls.filter((line) => !line.includes("--repo github.com/acme/enterprise-target")),
      doctorEnterpriseCalls: doctorCalls.filter((line) => line.startsWith("enterprise ")),
      doctorHasLabelList: doctorCalls.some((line) => line.startsWith("label list --repo github.com/acme/enterprise-target")),
      doctorHasPrList: doctorCalls.some((line) => line.startsWith("pr list --repo github.com/acme/enterprise-target")),
    }).toEqual({
      setupStatus: 0,
      setupStderr: "",
      slug: "acme/enterprise-target",
      setupErrors: 0,
      setupTargetFindings: [],
      setupBadCalls: [],
      setupEnterpriseCalls: [],
      labelCreateHasGithubHost: true,
      doctorFindings: [],
      doctorBadCalls: [],
      doctorEnterpriseCalls: [],
      doctorHasLabelList: true,
      doctorHasPrList: true,
    });
  });

  test.each([
    "https://github.com/acme/example.git",
    "https://github.com/acme/example",
    "https://github.com/acme/example/",
    "https://GITHUB.COM/acme/example.git",
    "https://www.github.com/acme/example.git",
    "https://user@github.com:443/acme/example.git",
    "http://github.com/acme/example.git/",
    "ssh://github.com/acme/example.git",
    "ssh://git@github.com:22/acme/example/",
    "git://github.com/acme/example.git",
    "git+ssh://git@github.com:22/acme/example.git",
    "git@github.com:acme/example.git",
    "git@GITHUB.COM:acme/example",
    "github.com:acme/example/",
    "www.github.com:acme/example.git",
  ])("accepted origin form %s passes setup and the real doctor", (origin) => {
    const repoRoot = makeTarget();
    initGitRepo(repoRoot, origin);
    const home = makeHome();
    const sourceRoot = makeIsolatedSource();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    const logFile = join(stubBin, "gh.log");
    write(labelsFile, JSON.stringify(ALL_LABELS.map((name) => ({ name }))));
    writeGhIntegrationStub(stubBin, labelsFile, logFile);

    const result = runSetupCli(repoRoot, home, stubBin, {}, sourceRoot);
    const calls = readGhLog(logFile);
    const badCalls = calls.filter((line) => !line.includes("--repo github.com/acme/example"));

    expect({
      origin,
      status: result.status,
      stderr: result.stderr,
      slug: result.report?.repoSlug,
      errors: result.report?.summary.errors,
      targetFindings: result.report?.doctor?.targetFindings ?? [],
      badCalls,
      doctorLabelList: calls.some((line) => line.startsWith("label list --repo github.com/acme/example")),
      doctorPrList: calls.some((line) => line.startsWith("pr list --repo github.com/acme/example")),
    }).toEqual({
      origin,
      status: 0,
      stderr: "",
      slug: "acme/example",
      errors: 0,
      targetFindings: [],
      badCalls: [],
      doctorLabelList: true,
      doctorPrList: true,
    });
  });

  test.each([
    "https://evil.example/github.com/acme/example.git",
    "https://notgithub.com/acme/example.git",
    "https://github.com/acme/example/extra.git",
    "git@github.com:acme/example/extra.git",
    "https://github.com/acme",
    "ftp://github.com/acme/example.git",
  ])("rejected origin form %s stops with zero files and zero labels", (origin) => {
    const repoRoot = makeTarget();
    initGitRepo(repoRoot, origin);
    const home = makeHome();
    const sourceRoot = makeIsolatedSource();
    const stubBin = sandbox("setup-tracer-stub-");
    const labelsFile = join(stubBin, "labels.json");
    const logFile = join(stubBin, "gh.log");
    write(labelsFile, JSON.stringify(ALL_LABELS.map((name) => ({ name }))));
    writeGhIntegrationStub(stubBin, labelsFile, logFile);

    const result = runSetupCli(repoRoot, home, stubBin, {}, sourceRoot);

    expect({
      origin,
      status: result.status,
      errors: result.report?.summary.errors ?? 0,
      originFinding: result.report?.findings.some(({ component }) => component === "setup-tracer:origin") ?? false,
      files: readdirSync(repoRoot).sort(),
      ghCalls: readGhLog(logFile),
    }).toEqual({
      origin,
      status: 1,
      errors: 1,
      originFinding: true,
      files: [".git"],
      ghCalls: [],
    });
  });
});
