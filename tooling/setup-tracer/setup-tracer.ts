#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { readTracerAdoptionContract } from "../doctor/doctor";
import type { CommandResult, DoctorFinding, DoctorReport } from "../doctor/doctor";

type TracerAdoptionContract = NonNullable<ReturnType<typeof readTracerAdoptionContract>["contract"]>;
type RunCommandOptions = { cwd?: string };
type RunCommand = (command: string, args: string[], options?: RunCommandOptions) => CommandResult;
type RunDoctor = (options: { sourceRoot: string; targetRoot: string; home: string }) => CommandResult;

type SetupActionKind = "create" | "update" | "unchanged" | "skip" | "conflict" | "error";
type SetupAction = { target: string; kind: SetupActionKind; detail: string };
type PlannedWrite = { path: string; content: string };
type SetupPlan = { actions: SetupAction[]; writes: PlannedWrite[]; findings: DoctorFinding[] };
type DoctorProof = {
  status: number | null;
  targetFindings: DoctorFinding[];
  ignoredSourceFindings: number;
  error?: string;
};
type SetupReport = {
  repoRoot: string;
  sourceRoot: string;
  repoSlug: string | null;
  dryRun: boolean;
  actions: SetupAction[];
  findings: DoctorFinding[];
  doctor: DoctorProof | null;
  summary: { errors: number; warnings: number; changes: number };
};
type ParsedArgs = {
  targetRoot: string;
  sourceRoot: string;
  home: string;
  json: boolean;
  dryRun: boolean;
  help: boolean;
};
type SetupOptions = {
  targetRoot: string;
  sourceRoot: string;
  home: string;
  dryRun?: boolean;
  runCommand?: RunCommand;
  runDoctor?: RunDoctor;
  writeFile?: (path: string, content: string) => void;
  mkdir?: (path: string) => void;
};

type LabelSpec = {
  name: string;
  color: string;
  description: string;
  meaning: string;
};

const CONTRACT_FILE = "tracer-adoption:v1";
const AGENTS_FILE = "AGENTS.md";
const WORKFLOW_FILE = "WORKFLOW.md";
const TRIAGE_LABELS_FILE = "docs/agents/triage-labels.md";
const ISSUE_TRACKER_FILE = "docs/agents/issue-tracker.md";
const CI_WORKFLOW_FILE = ".github/workflows/tracer-adoption.yml";
const CI_WORKFLOW_MARKER = "# setup-tracer:managed-workflow";
const WAYFINDING_REFERENCE = "skills/setup-tracer/references/wayfinding-operations.md";
const LABEL_LIST_LIMIT = "1000";

const AGENTS_BEGIN = "<!-- setup-tracer:agents:begin -->";
const AGENTS_END = "<!-- setup-tracer:agents:end -->";
const WORKFLOW_BEGIN = "<!-- setup-tracer:workflow:begin -->";
const WORKFLOW_END = "<!-- setup-tracer:workflow:end -->";
const WAYFINDING_BEGIN = "<!-- setup-tracer:wayfinding:begin -->";
const WAYFINDING_END = "<!-- setup-tracer:wayfinding:end -->";

const USAGE = `Usage: bun tooling/setup-tracer/setup-tracer.ts [options]

Options:
  --repo-root <path>    Target repository (default: current directory)
  --source-root <path>  tracer-workflow checkout (default: this script's repository)
  --home <path>         Home directory used for doctor runtime checks (default: $HOME)
  --dry-run             Plan changes without writing files or creating labels
  --json                Emit a JSON report
  -h, --help            Show this help
`;

const FALLBACK_LABEL = {
  color: "ededed",
  description: "Canonical Tracer workflow label",
  meaning: "Canonical Tracer workflow label",
};

const CANONICAL_LABEL_CATALOG: Record<string, Omit<LabelSpec, "name">> = {
  "needs-triage": {
    color: "fbca04",
    description: "Maintainer needs to evaluate this issue",
    meaning: "Maintainer needs to evaluate this issue",
  },
  "needs-info": {
    color: "d876e3",
    description: "Waiting on reporter for more information",
    meaning: "Waiting on reporter for more information",
  },
  "ready-for-agent": {
    color: "0e8a16",
    description: "Fully specified, ready for an AFK agent",
    meaning: "Fully specified, ready for an AFK agent",
  },
  "ready-for-human": {
    color: "1d76db",
    description: "Requires human implementation",
    meaning: "Requires human implementation",
  },
  wontfix: {
    color: "ededed",
    description: "Will not be actioned",
    meaning: "Will not be actioned",
  },
  bug: {
    color: "d73a4a",
    description: "Something isn't working",
    meaning: "Something isn't working",
  },
  enhancement: {
    color: "a2eeef",
    description: "New feature or request",
    meaning: "New feature or request",
  },
};

const GATE_LABELS: LabelSpec[] = [
  {
    name: "gate:merge-candidate",
    color: "0e8a16",
    description: "Trusted current-head merge-candidate verdict",
    meaning: "Trusted current-head merge-candidate verdict",
  },
  {
    name: "gate:needs-fix",
    color: "d93f0b",
    description: "Trusted current-head needs-fix verdict",
    meaning: "Trusted current-head needs-fix verdict",
  },
  {
    name: "gate:needs-human",
    color: "fbca04",
    description: "Trusted current-head needs-human verdict",
    meaning: "Trusted current-head needs-human verdict",
  },
  {
    name: "gate:blocked",
    color: "b60205",
    description: "Trusted current-head blocked verdict",
    meaning: "Trusted current-head blocked verdict",
  },
  {
    name: "gate:ready",
    color: "ededed",
    description: "Trusted current-head pull request readiness",
    meaning: "Trusted current-head pull request readiness",
  },
];

function finding(
  component: string,
  expected: string,
  observed: string,
  severity: DoctorFinding["severity"],
  action: string,
): DoctorFinding {
  return { component, expected, observed, severity, action };
}

const GIT_ENV_INJECTIONS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
]);

function gitSafeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (GIT_ENV_INJECTIONS.has(key) || /^GIT_CONFIG_(?:KEY|VALUE)_/.test(key)) delete env[key];
  }
  return env;
}

function defaultRunCommand(command: string, args: string[], options: RunCommandOptions = {}): CommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    cwd: options.cwd,
    env: command === "git" ? gitSafeEnv() : process.env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function defaultRunDoctor(options: { sourceRoot: string; targetRoot: string; home: string }): CommandResult {
  return defaultRunCommand(
    "bun",
    [join(options.sourceRoot, "tooling/doctor/doctor.ts"), "--json", "--repo-root", options.targetRoot, "--home", options.home],
    { cwd: options.sourceRoot },
  );
}

function parseArgs(argv: string[]): ParsedArgs {
  let targetRoot = process.cwd();
  let sourceRoot = resolve(import.meta.dir, "../..");
  let home = process.env.HOME ?? process.cwd();
  let json = false;
  let dryRun = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo-root") {
      const value = argv[++index];
      if (!value) throw new Error("--repo-root requires a path");
      targetRoot = value;
      continue;
    }
    if (arg === "--source-root") {
      const value = argv[++index];
      if (!value) throw new Error("--source-root requires a path");
      sourceRoot = value;
      continue;
    }
    if (arg === "--home") {
      const value = argv[++index];
      if (!value) throw new Error("--home requires a path");
      home = value;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  return {
    targetRoot: resolve(targetRoot),
    sourceRoot: resolve(sourceRoot),
    home: resolve(home),
    json,
    dryRun,
    help,
  };
}

function loadSourceContract(sourceRoot: string): { contract: TracerAdoptionContract; text: string } {
  const read = readTracerAdoptionContract(sourceRoot);
  if (read.finding || !read.contract) {
    throw new Error(`source ${CONTRACT_FILE} is invalid: ${read.finding?.observed ?? "missing contract"}`);
  }
  return {
    contract: read.contract,
    text: readFileSync(join(sourceRoot, CONTRACT_FILE), "utf8"),
  };
}

function parseGithubOrigin(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const scp = trimmed.match(/^(?:[^@\s/:]+@)?github\.com:(?<owner>[^/\s]+)\/(?<repo>[^/\s]+)$/i);
  if (scp?.groups) {
    const repo = scp.groups.repo.replace(/\.git$/i, "");
    if (repo) return `${scp.groups.owner}/${repo}`;
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
    if (url.hostname.toLowerCase() !== "github.com") return null;
    const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (segments.length !== 2) return null;
    const [owner, repoRaw] = segments;
    const repo = repoRaw.replace(/\.git$/i, "");
    if (!owner || !repo) return null;
    return `${owner}/${repo}`;
  } catch {
    return null;
  }
}

function resolveRepoSlug(targetRoot: string, runCommand: RunCommand): string | null {
  const result = runCommand("git", ["-C", targetRoot, "config", "--get", "remote.origin.url"]);
  if (result.status !== 0) return null;
  return parseGithubOrigin(result.stdout);
}

const MANAGED_PATHS = [
  CONTRACT_FILE,
  AGENTS_FILE,
  WORKFLOW_FILE,
  TRIAGE_LABELS_FILE,
  ISSUE_TRACKER_FILE,
  CI_WORKFLOW_FILE,
];

function verifyManagedPaths(targetRoot: string): string[] {
  const problems: string[] = [];
  for (const relativePath of MANAGED_PATHS) {
    const segments = relativePath.split("/");
    let current = targetRoot;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      let stats;
      try {
        stats = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        problems.push(`${relativePath}: could not inspect ${segments.slice(0, index + 1).join("/")}: ${(error as Error).message}`);
        break;
      }
      const prefix = segments.slice(0, index + 1).join("/");
      if (stats.isSymbolicLink()) {
        problems.push(`${relativePath}: ${prefix} is a symbolic link`);
        break;
      }
      const isFinal = index === segments.length - 1;
      if (!isFinal && !stats.isDirectory()) {
        problems.push(`${relativePath}: ${prefix} is not a directory`);
        break;
      }
      if (isFinal) {
        if (!stats.isFile()) {
          problems.push(`${relativePath}: existing path is not a regular file`);
        } else if (stats.nlink > 1) {
          problems.push(`${relativePath}: existing file has ${stats.nlink} hard links`);
        }
      }
    }
  }
  return problems;
}

function verifyTargetWorktreeRoot(targetRoot: string, runCommand: RunCommand): string | null {
  const result = runCommand("git", ["-C", targetRoot, "rev-parse", "--show-toplevel"]);
  if (result.status !== 0) {
    const observed = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("; ");
    return `target is not a Git worktree: ${observed || `exit status ${result.status ?? "unknown"}`}`;
  }
  const reportedRoot = result.stdout.trim();
  if (!reportedRoot) return "git rev-parse --show-toplevel returned no worktree root";
  try {
    const targetReal = realpathSync(targetRoot);
    const rootReal = realpathSync(reportedRoot);
    if (targetReal !== rootReal) {
      return `target is not the Git worktree root: ${targetRoot} resolves to ${targetReal}, but the worktree root is ${rootReal}`;
    }
  } catch (error) {
    return `could not resolve target worktree path: ${(error as Error).message}`;
  }
  return null;
}

function hasExactLine(text: string, line: string): boolean {
  return text.split(/\r?\n/).some((candidate) => candidate === line);
}

function stripNonContent(text: string): string {
  const visible: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const closes = fenceMatch
        && fenceMatch[1][0] === fence[0]
        && fenceMatch[1].length >= fence.length
        && trimmed.slice(fenceMatch[1].length).trim() === "";
      if (closes) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    let remaining = line;
    let output = "";
    while (remaining.length > 0) {
      if (inComment) {
        const end = remaining.indexOf("-->");
        if (end === -1) {
          remaining = "";
          break;
        }
        remaining = remaining.slice(end + 3);
        inComment = false;
      } else {
        const start = remaining.indexOf("<!--");
        if (start === -1) {
          output += remaining;
          break;
        }
        output += remaining.slice(0, start);
        remaining = remaining.slice(start + 4);
        inComment = true;
      }
    }
    visible.push(output);
  }
  return visible.join("\n");
}

function analyzeMarkers(text: string, begin: string, end: string): {
  lines: string[];
  beginLine: number | null;
  endLine: number | null;
} {
  const lines = text.split(/\r?\n/);
  const beginLines: number[] = [];
  const endLines: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === begin) {
      beginLines.push(index);
      continue;
    }
    if (line === end) {
      endLines.push(index);
      continue;
    }
    if (line.includes(begin) || line.includes(end)) {
      throw new Error("generated marker must be a standalone line");
    }
  }
  if (beginLines.length === 0 && endLines.length === 0) {
    return { lines, beginLine: null, endLine: null };
  }
  if (beginLines.length > 1 || endLines.length > 1) {
    throw new Error("duplicate generated marker blocks");
  }
  if (beginLines.length !== 1 || endLines.length !== 1 || endLines[0] < beginLines[0]) {
    throw new Error("malformed generated marker block");
  }
  return { lines, beginLine: beginLines[0], endLine: endLines[0] };
}

function upsertBlock(text: string, begin: string, end: string, body: string): { text: string; kind: "unchanged" | "update" } {
  const analyzed = analyzeMarkers(text, begin, end);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (analyzed.beginLine === null || analyzed.endLine === null) {
    const separator = text.length === 0 ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
    return { text: `${text}${separator}${begin}${eol}${body.split("\n").join(eol)}${eol}${end}${eol}`, kind: "update" };
  }
  const desiredLines = [begin, ...body.split("\n"), end];
  const current = analyzed.lines.slice(analyzed.beginLine, analyzed.endLine + 1).join("\n");
  const desired = desiredLines.join("\n");
  if (current === desired) return { text, kind: "unchanged" };
  const updated = [
    ...analyzed.lines.slice(0, analyzed.beginLine),
    ...desiredLines,
    ...analyzed.lines.slice(analyzed.endLine + 1),
  ].join(eol);
  return { text: updated, kind: "update" };
}

function renderAgentsBlock(): string {
  return [
    "## Tracer workflow",
    "",
    "Label authority: tracer-adoption:v1",
    "",
    "Workflow contract: `WORKFLOW.md`.",
    "Triage labels: `docs/agents/triage-labels.md`.",
  ].join("\n");
}

function renderWorkflowBlock(): string {
  return ["## Per-repo contract", "", "setup-matt-pocock-skills"].join("\n");
}

function labelSpecFor(canonical: string, actual: string): LabelSpec {
  const meta = CANONICAL_LABEL_CATALOG[canonical] ?? FALLBACK_LABEL;
  return { name: actual, ...meta };
}

function expectedLabels(contract: TracerAdoptionContract): LabelSpec[] {
  const byName = new Map<string, LabelSpec>();
  for (const { canonical, actual } of contract.labels) {
    if (!byName.has(actual)) byName.set(actual, labelSpecFor(canonical, actual));
  }
  for (const gateLabel of GATE_LABELS) {
    if (!byName.has(gateLabel.name)) byName.set(gateLabel.name, gateLabel);
  }
  return [...byName.values()];
}

function renderTriageLabelsDoc(contract: TracerAdoptionContract): string {
  const canonicalRows = contract.labels.map(({ canonical, actual }) => {
    const meaning = (CANONICAL_LABEL_CATALOG[canonical] ?? FALLBACK_LABEL).meaning;
    return `| \`${canonical}\` | \`${actual}\` | ${meaning} |`;
  });
  const gateRows = GATE_LABELS.map((label) => `| \`${label.name}\` | ${label.meaning} |`);
  return [
    "# Triage Labels",
    "",
    "The workflow speaks in terms of canonical labels. This file maps them to the actual label strings in this repository.",
    "",
    "| Canonical label | Label in this repository | Meaning |",
    "| --- | --- | --- |",
    ...canonicalRows,
    "",
    "## Review gate labels",
    "",
    "| Label | Meaning |",
    "| --- | --- |",
    ...gateRows,
    "",
  ].join("\n");
}

function renderCiWorkflow(): string {
  return [
    CI_WORKFLOW_MARKER,
    "name: Tracer Adoption",
    "",
    "on:",
    "  pull_request:",
    "  push:",
    "",
    "permissions:",
    "  contents: read",
    "  pull-requests: read",
    "",
    "jobs:",
    "  adoption:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Check out repository",
    "        uses: actions/checkout@v4",
    "      - name: Validate adoption contract and pointers",
    "        run: |",
    "          set -euo pipefail",
    "          jq -e '.schema_version == 1 and .contract == \"tracer-adoption:v1\"' tracer-adoption:v1",
    "          grep -qx 'Label authority: tracer-adoption:v1' AGENTS.md",
    "          grep -qx 'setup-matt-pocock-skills' WORKFLOW.md",
    "          test -f docs/agents/triage-labels.md",
    "      - name: Verify required labels",
    "        env:",
    "          GH_TOKEN: ${{ github.token }}",
    "        run: |",
    "          set -euo pipefail",
    "          expected=\"$(jq -r '.labels[].actual' tracer-adoption:v1; printf '%s\\n' gate:merge-candidate gate:needs-fix gate:needs-human gate:blocked gate:ready)\"",
    `          observed="$(gh label list --repo \"$GITHUB_REPOSITORY\" --limit ${LABEL_LIST_LIMIT} --json name --jq '.[].name')"`,
    "          missing=\"$(comm -23 <(printf '%s\\n' \"$expected\" | sort -u) <(printf '%s\\n' \"$observed\" | sort -u))\"",
    "          if [ -n \"$missing\" ]; then",
    "            printf 'Missing required labels:\\n%s\\n' \"$missing\" >&2",
    "            exit 1",
    "          fi",
    "",
  ].join("\n");
}

function workflowFiles(targetRoot: string): string[] {
  const directory = join(targetRoot, ".github/workflows");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
}

function planContract(
  plan: SetupPlan,
  targetRoot: string,
  sourceContract: TracerAdoptionContract,
  sourceText: string,
): void {
  const path = join(targetRoot, CONTRACT_FILE);
  if (!existsSync(path)) {
    plan.actions.push({ target: CONTRACT_FILE, kind: "create", detail: "canonical contract" });
    plan.writes.push({ path, content: sourceText });
    return;
  }

  const read = readTracerAdoptionContract(targetRoot);
  if (read.finding || !read.contract) {
    plan.actions.push({ target: CONTRACT_FILE, kind: "conflict", detail: read.finding?.observed ?? "unreadable contract" });
    plan.findings.push(finding(
      "setup-tracer:contract",
      `${CONTRACT_FILE} matches the canonical contract`,
      `conflict: ${read.finding?.observed ?? "unreadable contract"}`,
      "error",
      "Restore or remove the existing contract, then rerun setup-tracer.",
    ));
    return;
  }

  if (JSON.stringify(read.contract) !== JSON.stringify(sourceContract)) {
    plan.actions.push({ target: CONTRACT_FILE, kind: "conflict", detail: "existing contract differs from the canonical contract" });
    plan.findings.push(finding(
      "setup-tracer:contract",
      `${CONTRACT_FILE} matches the canonical contract`,
      "conflict: existing contract differs from the canonical contract",
      "error",
      "Restore the canonical contract or resolve the drift, then rerun setup-tracer.",
    ));
    return;
  }

  plan.actions.push({ target: CONTRACT_FILE, kind: "unchanged", detail: "canonical contract already present" });
}

function planAgents(plan: SetupPlan, targetRoot: string): void {
  const path = join(targetRoot, AGENTS_FILE);
  if (!existsSync(path)) {
    plan.actions.push({ target: AGENTS_FILE, kind: "create", detail: "minimal contract pointer" });
    plan.writes.push({
      path,
      content: `# AGENTS\n\n${AGENTS_BEGIN}\n${renderAgentsBlock()}\n${AGENTS_END}\n`,
    });
    return;
  }

  const text = readFileSync(path, "utf8");
  const authorities = text
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^Label authority:\s*(.+)$/)?.[1]?.trim())
    .filter((value): value is string => Boolean(value));
  const badAuthority = authorities.find((value) => value !== "tracer-adoption:v1");
  if (badAuthority) {
    plan.actions.push({ target: AGENTS_FILE, kind: "conflict", detail: `found Label authority: ${badAuthority}` });
    plan.findings.push(finding(
      "setup-tracer:agents",
      `${AGENTS_FILE} points to tracer-adoption:v1`,
      `conflict: found Label authority: ${badAuthority}`,
      "error",
      "Resolve the existing label-authority pointer, then rerun setup-tracer.",
    ));
    return;
  }

  const otherContracts = [...text.matchAll(/tracer-adoption:v(\d+)/g)].map((match) => match[1]).filter((version) => version !== "1");
  if (otherContracts.length > 0) {
    const version = otherContracts[0];
    plan.actions.push({ target: AGENTS_FILE, kind: "conflict", detail: `found tracer-adoption:v${version}` });
    plan.findings.push(finding(
      "setup-tracer:agents",
      `${AGENTS_FILE} points to tracer-adoption:v1`,
      `conflict: found tracer-adoption:v${version}`,
      "error",
      "Resolve the existing contract pointer, then rerun setup-tracer.",
    ));
    return;
  }

  try {
    const updated = upsertBlock(text, AGENTS_BEGIN, AGENTS_END, renderAgentsBlock());
    plan.actions.push({
      target: AGENTS_FILE,
      kind: updated.kind,
      detail: updated.kind === "update" ? "append or refresh the contract pointer" : "contract pointer already present",
    });
    if (updated.kind === "update") plan.writes.push({ path, content: updated.text });
  } catch (error) {
    plan.actions.push({ target: AGENTS_FILE, kind: "conflict", detail: (error as Error).message });
    plan.findings.push(finding(
      "setup-tracer:agents",
      `${AGENTS_FILE} has a well-formed generated marker block`,
      (error as Error).message,
      "error",
      "Repair or remove the generated marker block, then rerun setup-tracer.",
    ));
  }
}

function planWorkflow(plan: SetupPlan, targetRoot: string): void {
  const path = join(targetRoot, WORKFLOW_FILE);
  if (!existsSync(path)) {
    plan.actions.push({ target: WORKFLOW_FILE, kind: "create", detail: "minimal contract pointer" });
    plan.writes.push({
      path,
      content: `# WORKFLOW\n\n${WORKFLOW_BEGIN}\n${renderWorkflowBlock()}\n${WORKFLOW_END}\n`,
    });
    return;
  }

  const text = readFileSync(path, "utf8");
  const unexpected = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^setup-[A-Za-z0-9-]+$/.test(line) && line !== "setup-matt-pocock-skills");
  if (unexpected) {
    plan.actions.push({ target: WORKFLOW_FILE, kind: "conflict", detail: `found ${unexpected}` });
    plan.findings.push(finding(
      "setup-tracer:workflow",
      `${WORKFLOW_FILE} points to setup-matt-pocock-skills`,
      `conflict: found ${unexpected}`,
      "error",
      "Resolve the existing workflow pointer, then rerun setup-tracer.",
    ));
    return;
  }

  try {
    const updated = upsertBlock(text, WORKFLOW_BEGIN, WORKFLOW_END, renderWorkflowBlock());
    plan.actions.push({
      target: WORKFLOW_FILE,
      kind: updated.kind,
      detail: updated.kind === "update" ? "append or refresh the contract pointer" : "contract pointer already present",
    });
    if (updated.kind === "update") plan.writes.push({ path, content: updated.text });
  } catch (error) {
    plan.actions.push({ target: WORKFLOW_FILE, kind: "conflict", detail: (error as Error).message });
    plan.findings.push(finding(
      "setup-tracer:workflow",
      `${WORKFLOW_FILE} has a well-formed generated marker block`,
      (error as Error).message,
      "error",
      "Repair or remove the generated marker block, then rerun setup-tracer.",
    ));
  }
}

function tableRows(text: string): string[][] {
  return stripNonContent(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
}

function rowLabelName(cell: string | undefined): string | null {
  if (!cell) return null;
  const trimmed = cell.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function labelMappingProblem(
  text: string,
  labelName: string,
  isValidRow: (cells: string[]) => boolean,
  missingDetail: string,
): string | null {
  const rows = tableRows(text).filter((cells) => rowLabelName(cells[0]) === labelName);
  const validRows = rows.filter(isValidRow);
  if (validRows.length === 0) return missingDetail;
  const firstValidRow = JSON.stringify(validRows[0]);
  if (rows.length !== validRows.length || rows.some((cells) => JSON.stringify(cells) !== firstValidRow)) {
    return `${labelName} (conflicting duplicate rows)`;
  }
  return null;
}

function planTriageLabels(plan: SetupPlan, targetRoot: string, contract: TracerAdoptionContract): void {
  const path = join(targetRoot, TRIAGE_LABELS_FILE);
  if (!existsSync(path)) {
    plan.actions.push({ target: TRIAGE_LABELS_FILE, kind: "create", detail: "canonical-to-actual label mapping" });
    plan.writes.push({ path, content: renderTriageLabelsDoc(contract) });
    return;
  }

  const text = readFileSync(path, "utf8");
  const problems: string[] = [];
  for (const { canonical, actual } of contract.labels) {
    const problem = labelMappingProblem(
      text,
      canonical,
      (cells) => cells[0] === `\`${canonical}\`` && cells[1] === `\`${actual}\``,
      `${canonical}=${actual}`,
    );
    if (problem) problems.push(problem);
  }
  for (const label of GATE_LABELS) {
    const problem = labelMappingProblem(
      text,
      label.name,
      (cells) => cells[0] === `\`${label.name}\`` && cells[1] === label.meaning,
      label.name,
    );
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) {
    plan.actions.push({ target: TRIAGE_LABELS_FILE, kind: "conflict", detail: `label mapping conflict: ${problems.join(", ")}` });
    plan.findings.push(finding(
      "setup-tracer:triage-labels",
      `${TRIAGE_LABELS_FILE} contains every canonical and gate label mapping`,
      `label mapping conflict: ${problems.join(", ")}`,
      "error",
      "Add the missing mappings, remove conflicting rows, or remove the file to regenerate it, then rerun setup-tracer.",
    ));
    return;
  }

  plan.actions.push({ target: TRIAGE_LABELS_FILE, kind: "unchanged", detail: "label mapping already present" });
}

function planCiWorkflow(plan: SetupPlan, targetRoot: string): void {
  const files = workflowFiles(targetRoot);
  const otherFiles = files.filter((name) => name !== basename(CI_WORKFLOW_FILE));
  if (otherFiles.length > 0) {
    plan.actions.push({ target: CI_WORKFLOW_FILE, kind: "skip", detail: `existing workflow: ${otherFiles.join(", ")}` });
    return;
  }

  const path = join(targetRoot, CI_WORKFLOW_FILE);
  const content = renderCiWorkflow();
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8");
    if (existing === content) {
      plan.actions.push({ target: CI_WORKFLOW_FILE, kind: "unchanged", detail: "minimal adoption workflow already present" });
      return;
    }
    if (existing.split(/\r?\n/)[0] !== CI_WORKFLOW_MARKER) {
      plan.actions.push({ target: CI_WORKFLOW_FILE, kind: "skip", detail: `existing workflow: ${basename(CI_WORKFLOW_FILE)}` });
      return;
    }
    plan.actions.push({ target: CI_WORKFLOW_FILE, kind: "update", detail: "refresh the minimal adoption workflow" });
    plan.writes.push({ path, content });
    return;
  }

  plan.actions.push({ target: CI_WORKFLOW_FILE, kind: "create", detail: "minimal adoption workflow" });
  plan.writes.push({ path, content });
}

function planWayfinding(plan: SetupPlan, targetRoot: string, sourceRoot: string): void {
  const path = join(targetRoot, ISSUE_TRACKER_FILE);
  if (!existsSync(path)) {
    plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "skip", detail: "tracker doc missing" });
    plan.findings.push(finding(
      "setup-tracer:wayfinding",
      `${ISSUE_TRACKER_FILE} contains the current ## Wayfinding operations section`,
      "missing tracker doc",
      "warning",
      "Run setup-matt-pocock-skills to create the tracker doc, then rerun setup-tracer.",
    ));
    return;
  }

  const referencePath = join(sourceRoot, WAYFINDING_REFERENCE);
  if (!existsSync(referencePath)) {
    plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "error", detail: "Wayfinding reference missing" });
    plan.findings.push(finding(
      "setup-tracer:wayfinding",
      `${WAYFINDING_REFERENCE} exists`,
      "missing Wayfinding reference",
      "error",
      "Restore the setup-tracer Wayfinding reference, then rerun setup-tracer.",
    ));
    return;
  }

  const text = readFileSync(path, "utf8");
  const visibleText = stripNonContent(text);
  const currentSection = readFileSync(referencePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("<!--"))
    .join("\n")
    .trim();

  if (visibleText.includes("## Wayfinding operations")) {
    if (visibleText.includes(currentSection)) {
      plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "unchanged", detail: "current Wayfinding operations section already present" });
      return;
    }
    plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "skip", detail: "existing Wayfinding operations section is outdated" });
    plan.findings.push(finding(
      "setup-tracer:wayfinding",
      `${ISSUE_TRACKER_FILE} contains the current ## Wayfinding operations section`,
      "existing ## Wayfinding operations section is outdated; the current section was not applied",
      "warning",
      `Update the existing section from ${WAYFINDING_REFERENCE}, then rerun setup-tracer.`,
    ));
    return;
  }

  const githubTracker = /\bgh issue\b/i.test(visibleText)
    || visibleText.split(/\r?\n/).some((line) => {
      if (!/\bGitHub\b/i.test(line)) return false;
      const negatedBefore = /\b(?:do not|don't|does not|doesn't|not|no|never|without)\b[^.\n]*\bGitHub\b/i.test(line);
      const negatedAfter = /\bGitHub\b[^.\n]*\b(?:is not|isn't|not used|unused)\b/i.test(line);
      return !negatedBefore && !negatedAfter;
    });
  if (!githubTracker) {
    plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "skip", detail: "tracker doc is not GitHub-based" });
    plan.findings.push(finding(
      "setup-tracer:wayfinding",
      `${ISSUE_TRACKER_FILE} contains the current ## Wayfinding operations section`,
      "tracker doc is not GitHub-based; the current section was not added",
      "warning",
      "Add the current Wayfinding operations section for the tracker in use.",
    ));
    return;
  }

  try {
    const updated = upsertBlock(text, WAYFINDING_BEGIN, WAYFINDING_END, currentSection);
    plan.actions.push({
      target: ISSUE_TRACKER_FILE,
      kind: updated.kind,
      detail: updated.kind === "update" ? "append the current Wayfinding operations section" : "Wayfinding operations already present",
    });
    if (updated.kind === "update") plan.writes.push({ path, content: updated.text });
  } catch (error) {
    plan.actions.push({ target: ISSUE_TRACKER_FILE, kind: "conflict", detail: (error as Error).message });
    plan.findings.push(finding(
      "setup-tracer:wayfinding",
      `${ISSUE_TRACKER_FILE} has a well-formed generated marker block`,
      (error as Error).message,
      "error",
      "Repair or remove the generated marker block, then rerun setup-tracer.",
    ));
  }
}

function buildPlan(
  targetRoot: string,
  sourceRoot: string,
  sourceContract: TracerAdoptionContract,
  sourceText: string,
): SetupPlan {
  const plan: SetupPlan = { actions: [], writes: [], findings: [] };
  planContract(plan, targetRoot, sourceContract, sourceText);
  planAgents(plan, targetRoot);
  planWorkflow(plan, targetRoot);
  planTriageLabels(plan, targetRoot, sourceContract);
  planCiWorkflow(plan, targetRoot);
  planWayfinding(plan, targetRoot, sourceRoot);
  return plan;
}

function labelNamesFromJson(parsed: unknown): Set<string> {
  return new Set(
    Array.isArray(parsed)
      ? parsed
        .map((item) => (item && typeof item === "object" && "name" in item ? String((item as { name?: unknown }).name) : null))
        .filter((name): name is string => Boolean(name))
      : [],
  );
}

function listLabelNames(
  repoSlug: string,
  runCommand: RunCommand,
  phase: "read" | "verify",
): { names: Set<string> } | { error: string } {
  const result = runCommand("gh", ["label", "list", "--repo", repoSlug, "--limit", LABEL_LIST_LIMIT, "--json", "name"]);
  if (result.status !== 0) {
    const observed = [result.stderr.trim(), result.stdout.trim(), `exit status ${result.status ?? "unknown"}`].filter(Boolean).join("; ");
    return { error: `gh label list failed${phase === "verify" ? " after create" : ""}: ${observed}` };
  }
  try {
    return { names: labelNamesFromJson(JSON.parse(result.stdout)) };
  } catch (error) {
    return { error: `could not parse gh label list output${phase === "verify" ? " after create" : ""}: ${(error as Error).message}` };
  }
}

function planLabels(
  repoSlug: string,
  contract: TracerAdoptionContract,
  runCommand: RunCommand,
  dryRun: boolean,
): { actions: SetupAction[]; findings: DoctorFinding[] } {
  const actions: SetupAction[] = [];
  const findings: DoctorFinding[] = [];
  const listed = listLabelNames(repoSlug, runCommand, "read");
  if ("error" in listed) {
    findings.push(finding(
      "setup-tracer:labels",
      `read GitHub labels for ${repoSlug}`,
      listed.error,
      "error",
      "Fix GitHub access for the target repository, then rerun setup-tracer.",
    ));
    return { actions, findings };
  }
  const observedNames = listed.names;

  for (const label of expectedLabels(contract)) {
    if (observedNames.has(label.name)) {
      actions.push({ target: `label:${label.name}`, kind: "unchanged", detail: "label already present" });
      continue;
    }

    if (dryRun) {
      actions.push({ target: `label:${label.name}`, kind: "create", detail: "would create label" });
      continue;
    }

    const create = runCommand("gh", [
      "label",
      "create",
      label.name,
      "--repo",
      repoSlug,
      "--color",
      label.color,
      "--description",
      label.description,
    ]);
    if (create.status === 0 || /\balready[_ ]exists\b/i.test(create.stderr)) {
      actions.push({ target: `label:${label.name}`, kind: "create", detail: "created label" });
      continue;
    }

    const observedError = [create.stderr.trim(), create.stdout.trim(), `exit status ${create.status ?? "unknown"}`].filter(Boolean).join("; ");
    actions.push({ target: `label:${label.name}`, kind: "error", detail: `create failed: ${observedError}` });
    findings.push(finding(
      "setup-tracer:labels",
      `create GitHub label ${label.name}`,
      `gh label create failed: ${observedError}`,
      "error",
      "Fix GitHub access for the target repository, then rerun setup-tracer.",
    ));
    return { actions, findings };
  }

  if (!dryRun) {
    const relisted = listLabelNames(repoSlug, runCommand, "verify");
    if ("error" in relisted) {
      findings.push(finding(
        "setup-tracer:labels",
        `verify GitHub labels for ${repoSlug}`,
        relisted.error,
        "error",
        "Fix GitHub access for the target repository, then rerun setup-tracer.",
      ));
      return { actions, findings };
    }
    const missing = expectedLabels(contract).filter(({ name }) => !relisted.names.has(name));
    if (missing.length > 0) {
      for (const label of missing) {
        actions.push({ target: `label:${label.name}`, kind: "error", detail: "label missing after create" });
      }
      findings.push(finding(
        "setup-tracer:labels",
        `every canonical and gate label exists for ${repoSlug}`,
        `missing after create: ${missing.map(({ name }) => name).join(", ")}`,
        "error",
        "Fix GitHub label permissions or the create failure, then rerun setup-tracer.",
      ));
    }
  }

  return { actions, findings };
}

function isTargetFinding(item: DoctorFinding, targetRoot: string): boolean {
  const targetBase = basename(targetRoot);
  return item.component.includes(targetRoot)
    || item.component === `repo-contract:${targetBase}`
    || item.component === "contract:tracer-adoption:v1";
}

function runDoctorProof(options: {
  sourceRoot: string;
  targetRoot: string;
  home: string;
  runDoctor: RunDoctor;
}): DoctorProof {
  const result = options.runDoctor(options);
  if (result.status === 2) {
    return {
      status: result.status,
      targetFindings: [],
      ignoredSourceFindings: 0,
      error: result.stderr.trim() || "doctor CLI failed",
    };
  }
  if (result.status !== 0 && result.status !== 1) {
    return {
      status: result.status,
      targetFindings: [],
      ignoredSourceFindings: 0,
      error: result.stderr.trim() || `doctor exited with status ${result.status ?? "unknown"}`,
    };
  }

  let report: DoctorReport;
  try {
    report = JSON.parse(result.stdout) as DoctorReport;
  } catch (error) {
    return {
      status: result.status,
      targetFindings: [],
      ignoredSourceFindings: 0,
      error: `could not parse doctor JSON: ${(error as Error).message}`,
    };
  }

  const targetFindings = report.findings.filter((item) => isTargetFinding(item, options.targetRoot));
  return {
    status: result.status,
    targetFindings,
    ignoredSourceFindings: report.findings.length - targetFindings.length,
  };
}

function summarize(actions: SetupAction[], findings: DoctorFinding[]): SetupReport["summary"] {
  return {
    errors: findings.filter((item) => item.severity === "error").length,
    warnings: findings.filter((item) => item.severity === "warning").length,
    changes: actions.filter((item) => item.kind === "create" || item.kind === "update").length,
  };
}

function applySetup(options: SetupOptions): SetupReport {
  const targetRoot = resolve(options.targetRoot);
  const sourceRoot = resolve(options.sourceRoot);
  const home = resolve(options.home);
  const dryRun = options.dryRun ?? false;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const runDoctor = options.runDoctor ?? defaultRunDoctor;
  const writeFile = options.writeFile ?? ((path: string, content: string) => writeFileSync(path, content, "utf8"));
  const mkdir = options.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true }));
  const actions: SetupAction[] = [];
  const findings: DoctorFinding[] = [];
  let repoSlug: string | null = null;
  let doctor: DoctorProof | null = null;

  try {
    if (!existsSync(targetRoot) || !statSync(targetRoot).isDirectory()) {
      throw new Error(`target repository does not exist or is not a directory: ${targetRoot}`);
    }
    if (!existsSync(join(sourceRoot, CONTRACT_FILE)) || !existsSync(join(sourceRoot, "tooling/doctor/doctor.ts"))) {
      throw new Error(`source checkout is missing ${CONTRACT_FILE} or tooling/doctor/doctor.ts: ${sourceRoot}`);
    }

    const targetProblem = verifyTargetWorktreeRoot(targetRoot, runCommand);
    if (targetProblem) {
      findings.push(finding(
        "setup-tracer:target",
        "target is the root of a Git worktree",
        targetProblem,
        "error",
        "Point --repo-root at the root of the Git worktree, then rerun setup-tracer.",
      ));
      return {
        repoRoot: targetRoot,
        sourceRoot,
        repoSlug,
        dryRun,
        actions,
        findings,
        doctor,
        summary: summarize(actions, findings),
      };
    }

    const pathProblems = verifyManagedPaths(targetRoot);
    if (pathProblems.length > 0) {
      findings.push(finding(
        "setup-tracer:paths",
        "managed paths are real files inside the target worktree",
        pathProblems.join("; "),
        "error",
        "Replace symlinked or hard-linked managed paths with regular files inside the target worktree, then rerun setup-tracer.",
      ));
      return {
        repoRoot: targetRoot,
        sourceRoot,
        repoSlug,
        dryRun,
        actions,
        findings,
        doctor,
        summary: summarize(actions, findings),
      };
    }

    const { contract, text } = loadSourceContract(sourceRoot);
    repoSlug = resolveRepoSlug(targetRoot, runCommand);
    if (!repoSlug) {
      findings.push(finding(
        "setup-tracer:origin",
        "target repository has a GitHub origin remote",
        "missing or non-GitHub origin",
        "error",
        "Add a GitHub origin remote, then rerun setup-tracer.",
      ));
      return {
        repoRoot: targetRoot,
        sourceRoot,
        repoSlug,
        dryRun,
        actions,
        findings,
        doctor,
        summary: summarize(actions, findings),
      };
    }

    const plan = buildPlan(targetRoot, sourceRoot, contract, text);
    actions.push(...plan.actions);
    findings.push(...plan.findings);

    if (!findings.some((item) => item.severity === "error")) {
      const labelPlan = planLabels(repoSlug, contract, runCommand, dryRun);
      actions.push(...labelPlan.actions);
      findings.push(...labelPlan.findings);
    }

    if (!findings.some((item) => item.severity === "error") && !dryRun) {
      for (const write of plan.writes) {
        try {
          mkdir(dirname(write.path));
          writeFile(write.path, write.content);
        } catch (error) {
          const failed = plan.actions.find((item) => write.path.endsWith(item.target));
          if (failed) {
            failed.kind = "error";
            failed.detail = `write failed: ${(error as Error).message}`;
          }
          findings.push(finding(
            "setup-tracer:write",
            `write ${write.path}`,
            `failed: ${(error as Error).message}`,
            "error",
            "Fix the filesystem error, then rerun setup-tracer.",
          ));
          break;
        }
      }
    }

    if (!findings.some((item) => item.severity === "error") && !dryRun) {
      doctor = runDoctorProof({ sourceRoot, targetRoot, home, runDoctor });
      if (doctor.error) {
        findings.push(finding(
          "setup-tracer:doctor",
          "tooling/doctor produces a readable target report",
          doctor.error,
          "error",
          "Fix the doctor invocation, then rerun setup-tracer.",
        ));
      }
      findings.push(...doctor.targetFindings);
    }
  } catch (error) {
    findings.push(finding(
      "setup-tracer",
      "setup completes",
      (error as Error).message,
      "error",
      "Fix the reported setup error, then rerun setup-tracer.",
    ));
  }

  return {
    repoRoot: targetRoot,
    sourceRoot,
    repoSlug,
    dryRun,
    actions,
    findings,
    doctor,
    summary: summarize(actions, findings),
  };
}

function renderReport(report: SetupReport): string {
  const lines = [
    `setup-tracer: ${report.dryRun ? "dry-run" : "apply"} ${report.repoRoot}`,
    `source: ${report.sourceRoot}`,
    `repo: ${report.repoSlug ?? "<unresolved>"}`,
  ];

  if (report.actions.length > 0) {
    lines.push("actions:");
    for (const action of report.actions) {
      lines.push(`- ${action.kind} ${action.target}${action.detail ? ` (${action.detail})` : ""}`);
    }
  }

  if (report.findings.length > 0) {
    lines.push("findings:");
    for (const item of report.findings) {
      lines.push(`- [${item.severity}] ${item.component}: ${item.observed}`);
      lines.push(`  expected: ${item.expected}`);
      lines.push(`  action: ${item.action}`);
    }
  }

  if (report.doctor) {
    lines.push(
      `doctor: status=${report.doctor.status ?? "unknown"}; target findings=${report.doctor.targetFindings.length}; ignored source findings=${report.doctor.ignoredSourceFindings}`,
    );
    if (report.doctor.error) lines.push(`doctor error: ${report.doctor.error}`);
  }

  lines.push(`summary: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.changes} change(s)`);
  return `${lines.join("\n")}\n`;
}

function runCli(argv: string[]): number {
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const report = applySetup({
      targetRoot: parsed.targetRoot,
      sourceRoot: parsed.sourceRoot,
      home: parsed.home,
      dryRun: parsed.dryRun,
    });
    process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
    return report.summary.errors > 0 ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = runCli(Bun.argv.slice(2));
}

export {
  GATE_LABELS,
  applySetup,
  expectedLabels,
  hasExactLine,
  isTargetFinding,
  parseArgs,
  renderAgentsBlock,
  renderCiWorkflow,
  renderReport,
  renderTriageLabelsDoc,
  renderWorkflowBlock,
  runCli,
};
export type { DoctorProof, LabelSpec, ParsedArgs, SetupAction, SetupReport, TracerAdoptionContract };
