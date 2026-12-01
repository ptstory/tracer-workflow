import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "bun:test";

import {
  agentNameForIssue,
  branchForIssue,
  createLaunchAdapter,
  HerdrCommandError,
  launchIssues,
  parseArgs,
  parseIssueRef,
  parseRepositoryMap,
  slugifyIssueTitle,
  type AgentDetails,
  type CreatedWorktree,
  type IssueDetails,
  type IssueRef,
  type LaunchAdapter,
  type LaunchDependencies,
  type LaunchOptions,
  type WorktreeDetails,
} from "./launch";

const tempDirs: string[] = [];

function sandbox(): string {
  const path = mkdtempSync(join(tmpdir(), "launch-lanes-"));
  tempDirs.push(path);
  return path;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function issue(repo: string, number: number): IssueRef {
  return parseIssueRef(`${repo}#${number}`);
}

function options(issues: IssueRef[], overrides: Partial<LaunchOptions> = {}): LaunchOptions {
  return {
    issues,
    repositoriesFile: "repositories.json",
    max: 3,
    allowSameRepo: false,
    dryRun: false,
    ...overrides,
  };
}

type AdapterHarness = {
  adapter: LaunchAdapter;
  calls: string[];
  repositoryPaths: Map<string, string>;
  agents: AgentDetails[];
  worktrees: Map<string, WorktreeDetails[]>;
  issues: Map<string, IssueDetails>;
  worktreeRoot: string;
};

function makeAdapter(repositoryPaths: Map<string, string>, initial: Partial<AdapterHarness> = {}): AdapterHarness {
  const root = sandbox();
  const calls: string[] = [];
  const agents = initial.agents ?? [];
  const worktrees = initial.worktrees ?? new Map<string, WorktreeDetails[]>();
  const issueDetails = initial.issues ?? new Map<string, IssueDetails>();
  let created = 0;
  const adapter: LaunchAdapter = {
    checkHerdr: () => { calls.push("checkHerdr"); },
    getIssue: (reference) => {
      calls.push(`getIssue:${reference.repo}#${reference.number}`);
      const found = issueDetails.get(`${reference.repo}#${reference.number}`);
      if (!found) throw new Error("issue not found");
      return found;
    },
    listAgents: () => { calls.push("listAgents"); return agents; },
    waitForCrush: (paneId) => {
      calls.push(`waitForCrush:${paneId}`);
      return { name: "crush", state: "idle", cwd: "/tmp", paneId, kind: "crush" };
    },
    listWorktrees: (repositoryPath) => worktrees.get(repositoryPath) ?? [],
    getDefaultBranch: (repo) => { calls.push(`defaultBranch:${repo}`); return "main"; },
    fetchBaseCommit: (repositoryPath, branch) => { calls.push(`fetch:${repositoryPath}:${branch}`); return "a".repeat(40); },
    createWorktree: (repositoryPath, branch, _base, label) => {
      calls.push(`createWorktree:${repositoryPath}:${branch}:${label}`);
      created += 1;
      const path = join(root, "worktrees", basename(repositoryPath), branch);
      mkdirSync(path, { recursive: true });
      const result: CreatedWorktree = { path, workspaceId: `w${created}`, tabId: `w${created}:t1`, paneId: `w${created}:p1` };
      const entries = worktrees.get(repositoryPath) ?? [];
      entries.push({ path, branch, workspaceId: result.workspaceId });
      worktrees.set(repositoryPath, entries);
      return result;
    },
    startCrush: (worktree) => { calls.push(`startCrush:${worktree.paneId}`); },
    renameAgent: (paneId, name) => { calls.push(`renameAgent:${paneId}:${name}`); },
    deliverInitialPrompt: (name, prompt) => {
      calls.push(`deliverInitialPrompt:${name}:${prompt}`);
      return { state: "working" };
    },
  };
  return { adapter, calls, repositoryPaths, agents, worktrees, issues: issueDetails, worktreeRoot: join(root, "worktrees") };
}

function dependencies(harness: AdapterHarness, emit: (line: string) => void = () => {}, promptTemplate = "Work on {repo}#{issue}."): LaunchDependencies {
  return {
    adapter: harness.adapter,
    home: sandbox(),
    herdrWorktreesRoot: harness.worktreeRoot,
    promptTemplate,
    emit,
  };
}

function setupRepos(root: string, repos: string[]): Map<string, string> {
  const mapping = new Map<string, string>();
  for (const repo of repos) {
    const path = join(root, repo.replace("/", "-"));
    mkdirSync(path, { recursive: true });
    mapping.set(repo, path);
  }
  return mapping;
}

describe("tooling/launch-lanes/launch.ts", () => {
  test("parses explicit issue references and launch flags", () => {
    expect(parseIssueRef("sample/thread-atlas#23")).toEqual({ owner: "sample", repository: "thread-atlas", repo: "sample/thread-atlas", number: 23 });
    expect(parseArgs(["--max", "2", "--allow-same-repo", "--dry-run", "--repositories", "~/repos.json", "sample/launch-target#292"], "/test-home")).toEqual({
      issues: [issue("sample/launch-target", 292)],
      repositoriesFile: "/test-home/repos.json",
      max: 2,
      allowSameRepo: true,
      dryRun: true,
    });
    expect(() => parseIssueRef("sample/tracer-workflow#0")).toThrow("invalid issue reference");
    expect(() => parseArgs(["--max", "0", "sample/repo#1"])).toThrow("positive integer");
  });

  test("maps repository checkouts and expands home paths", () => {
    expect(parseRepositoryMap('{"sample/repository":"~/Code/repository"}', "/test-home")).toEqual(
      new Map([["sample/repository", "/test-home/Code/repository"]]),
    );
    expect(() => parseRepositoryMap('{"sample/repository":42}')).toThrow("invalid repository mapping");
  });

  test("matches the GitHub issue workspace slug contract", () => {
    expect(slugifyIssueTitle("CI: rename discipline.yml, unify commit rules, enforce PR body contract")).toBe("ci-rename-discipline-yml-unify-commit-ru");
    expect(branchForIssue(issue("sample/repo", 8), "!!!")).toBe("issue-8");
    expect(branchForIssue(issue("sample/repo", 14), "Protect share-stats endpoint when SHARE_STATS_KEY is unset")).toBe("14-protect-share-stats-endpoint-when-share");
    expect(agentNameForIssue(issue("sample/thread-atlas", 23))).toBe("lane-sample-thre-ff7f4a5311fb-23");
    const firstLongRepoName = agentNameForIssue(issue("sample/very-long-shared-repository-name-first", 23));
    const secondLongRepoName = agentNameForIssue(issue("sample/very-long-shared-repository-name-second", 23));
    expect(firstLongRepoName).not.toBe(secondLongRepoName);
    expect(firstLongRepoName).toHaveLength(32);
    for (const name of [agentNameForIssue(issue("Sample/Uppercase-Repository", 23)), firstLongRepoName, secondLongRepoName]) {
      expect(name).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
    }
  });

  test("dry-run plans within max without creating worktrees or panes", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo-a", "sample/repo-b"]);
    const refs = [issue("sample/repo-a", 1), issue("sample/repo-b", 2), issue("sample/repo-a", 3), issue("sample/repo-b", 4)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });
    const deps = dependencies(harness);

    const results = launchIssues(options(refs, { dryRun: true }), repositories, deps);

    expect(results.map(({ status }) => status)).toEqual(["planned", "planned", "skipped", "skipped"]);
    expect(results[2].detail).toContain("another lane for this repository");
    expect(results[3].detail).toContain("another lane for this repository");
    expect(harness.calls.some((call) => call.startsWith("createWorktree"))).toBe(false);
    expect(harness.calls.some((call) => call.startsWith("startCrush"))).toBe(false);
    expect(harness.calls.some((call) => call.startsWith("renameAgent"))).toBe(false);
    expect(harness.calls.some((call) => call.startsWith("deliverInitialPrompt"))).toBe(false);
  });

  test("launches three lanes across two repositories when same-repo concurrency is allowed", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo-a", "sample/repo-b"]);
    const refs = [issue("sample/repo-a", 1), issue("sample/repo-a", 2), issue("sample/repo-b", 3)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });
    const lines: string[] = [];

    const results = launchIssues(options(refs, { allowSameRepo: true }), repositories, dependencies(harness, (line) => lines.push(line), "Implement {repo}#{issue}"));

    expect(results.map(({ status }) => status)).toEqual(["started", "started", "started"]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("agent lane-sample-repo--cbe48f8cffbd-1, workspace w1");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(3);
    expect(harness.calls.filter((call) => call.startsWith("renameAgent"))).toHaveLength(3);
    expect(harness.calls.filter((call) => call.startsWith("waitForCrush"))).toHaveLength(3);
    expect(harness.calls.filter((call) => call.startsWith("deliverInitialPrompt"))).toHaveLength(3);
    expect(harness.calls).toContain("deliverInitialPrompt:w1:p1:Implement sample/repo-a#1");
    for (const result of results) {
      const path = join(harness.worktreeRoot, basename(repositories.get(result.issue.repo)!), branchForIssue(result.issue, `Issue ${result.issue.number}`));
      expect(readFileSync(join(path, ".crush", ".gitignore"), "utf8")).toBe("*\n");
      expect(readFileSync(join(path, ".crush", "init"), "utf8")).toBe("");
    }
  });

  test("skips closed, blocked, missing-mapped, and duplicate worktree issues while continuing", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo"]);
    const refs = [issue("sample/repo", 1), issue("sample/repo", 2), issue("sample/repo", 3), issue("sample/repo", 4), issue("sample/repo", 5)];
    const issues = new Map<string, IssueDetails>([
      ["sample/repo#1", { title: "Closed", state: "closed", labels: ["ready-for-agent"] }],
      ["sample/repo#2", { title: "Blocked", state: "open", labels: ["blocked"] }],
      ["sample/repo#3", { title: "Duplicate", state: "open", labels: ["ready-for-agent"] }],
      ["sample/repo#4", { title: "Missing map", state: "open", labels: ["ready-for-agent"] }],
      ["sample/repo#5", { title: "Continue", state: "open", labels: ["ready-for-agent"] }],
    ]);
    const repositoryPath = repositories.get("sample/repo")!;
    const harness = makeAdapter(repositories, { issues, worktrees: new Map([[repositoryPath, [{ path: "duplicate-worktree", branch: "3-duplicate", workspaceId: "w0" }, { path: "missing-map-worktree", branch: "4-missing-map", workspaceId: "w0" }]]]) });
    const results = launchIssues(options(refs, { allowSameRepo: true, max: 5 }), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["skipped", "skipped", "skipped", "skipped", "started"]);
    expect(results[0].detail).toContain("closed");
    expect(results[1].detail).toContain("HITL or blocked");
    expect(results[2].detail).toContain("worktree already exists");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree:"))).toEqual([
      `createWorktree:${repositoryPath}:5-continue:${agentNameForIssue(issue("sample/repo", 5))}`,
    ]);
  });

  test("caps starts at --max even when same-repository launches are allowed", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo-a", "sample/repo-b", "sample/repo-c"]);
    const refs = [issue("sample/repo-a", 1), issue("sample/repo-b", 2), issue("sample/repo-c", 3)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });

    const results = launchIssues(options(refs, { allowSameRepo: true, max: 2 }), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["started", "started", "skipped"]);
    expect(results[2].detail).toContain("--max 2");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(2);
  });

  test("reserves same-repository concurrency after Crush starts but wait times out", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo"]);
    const refs = [issue("sample/repo", 1), issue("sample/repo", 2)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });
    harness.adapter.waitForCrush = (paneId) => {
      harness.calls.push(`waitForCrush:${paneId}`);
      throw new Error("timeout waiting for Crush");
    };

    const results = launchIssues(options(refs, { max: 3 }), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["skipped", "skipped"]);
    expect(results[0].detail).toContain("timeout waiting for Crush");
    expect(results[1].detail).toContain("another lane for this repository");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(1);
    expect(harness.calls.filter((call) => call.startsWith("startCrush"))).toHaveLength(1);
  });

  test("aborts promptly on Herdr server loss during delivery without processing a second issue", () => {
    const repositories = setupRepos(sandbox(), ["sample/repo-a", "sample/repo-b"]);
    const refs = [issue("sample/repo-a", 1), issue("sample/repo-b", 2)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });
    const delivery = createLaunchAdapter((_command, args) => {
      if (args[0] === "agent" && args[1] === "wait") return JSON.stringify({ agent: { state: "idle" } });
      if (args[0] === "pane" && args[1] === "send-text") {
        throw Object.assign(new Error("Herdr command failed"), { stderr: "could not connect to Herdr server: connection refused" });
      }
      return "{}";
    });
    harness.adapter.startCrush = delivery.startCrush;
    harness.adapter.deliverInitialPrompt = delivery.deliverInitialPrompt;

    expect(() => launchIssues(options(refs), repositories, dependencies(harness))).toThrow(HerdrCommandError);
    expect(harness.calls.filter((call) => call.startsWith("getIssue:"))).toEqual(["getIssue:sample/repo-a#1"]);
    expect(harness.calls.filter((call) => call.startsWith("createWorktree:"))).toHaveLength(1);
  });

  test("reserves --max after blocked, stalled, or timed-out delivery", () => {
    for (const [code, message] of [
      ["agent_prompt_stalled", "prompt did not reach working"],
      ["agent_blocked", "question dialog"],
      ["timeout", "timed out waiting for agent status"],
    ]) {
      const root = sandbox();
      const repositories = setupRepos(root, ["sample/repo-a", "sample/repo-b"]);
      const refs = [issue("sample/repo-a", 1), issue("sample/repo-b", 2)];
      const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
      const harness = makeAdapter(repositories, { issues });
      const delivery = createLaunchAdapter((_command, args) => {
        if (args[0] === "agent" && args[1] === "wait") {
          throw Object.assign(new Error("Herdr command failed"), { stderr: JSON.stringify({ id: "cli:agent:wait", error: { code, message } }) });
        }
        return "{}";
      });
      harness.adapter.startCrush = (worktree) => {
        harness.calls.push(`startCrush:${worktree.paneId}`);
        delivery.startCrush(worktree);
      };
      harness.adapter.deliverInitialPrompt = delivery.deliverInitialPrompt;

      const results = launchIssues(options(refs, { allowSameRepo: true, max: 1 }), repositories, dependencies(harness));

      expect(results.map(({ status }) => status)).toEqual(["failed", "skipped"]);
      expect(results[0].detail).toContain(message);
      expect(results[1].detail).toContain("--max 1");
      expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(1);
      expect(harness.calls.filter((call) => call.startsWith("startCrush"))).toHaveLength(1);
    }
  });

  test("fails when the prompt never reaches working and keeps capacity reserved", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo-a", "sample/repo-b"]);
    const refs = [issue("sample/repo-a", 1), issue("sample/repo-b", 2)];
    const issues = new Map(refs.map((reference) => [`${reference.repo}#${reference.number}`, { title: `Issue ${reference.number}`, state: "open", labels: ["ready-for-agent"] }]));
    const harness = makeAdapter(repositories, { issues });
    harness.adapter.deliverInitialPrompt = (name, prompt) => {
      harness.calls.push(`deliverInitialPrompt:${name}:${prompt}`);
      return { state: "idle" };
    };

    const results = launchIssues(options(refs, { allowSameRepo: true, max: 1 }), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["failed", "skipped"]);
    expect(results[0].detail).toContain("not working");
    expect(results[1].detail).toContain("--max 1");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(1);
    expect(harness.calls.filter((call) => call.startsWith("startCrush"))).toHaveLength(1);
  });

  test("skips missing, closed, HITL, and unmapped issues while launching eligible work", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo"]);
    const missingCheckout = join(root, "missing-checkout");
    repositories.set("sample/missing", missingCheckout);
    const refs = [issue("sample/unmapped", 1), issue("sample/missing", 2), issue("sample/repo", 3), issue("sample/repo", 4), issue("sample/repo", 5), issue("sample/repo", 6), issue("sample/repo", 7)];
    const issues = new Map<string, IssueDetails>([
      ["sample/unmapped#1", { title: "No mapping", state: "open", labels: ["ready-for-agent"] }],
      ["sample/missing#2", { title: "Missing checkout", state: "open", labels: ["ready-for-agent"] }],
      ["sample/repo#3", { title: "HITL label", state: "open", labels: ["ready-for-agent", "HITL"] }],
      ["sample/repo#4", { title: "[needs-human] Decision", state: "open", labels: ["ready-for-agent"] }],
      ["sample/repo#5", { title: "Closed", state: "closed", labels: ["ready-for-agent"] }],
      ["sample/repo#7", { title: "Continue", state: "open", labels: ["ready-for-agent"] }],
    ]);
    const harness = makeAdapter(repositories, { issues });

    const results = launchIssues(options(refs, { allowSameRepo: true, max: 7 }), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["skipped", "skipped", "skipped", "skipped", "skipped", "skipped", "started"]);
    expect(results[0].detail).toContain("no checkout mapping");
    expect(results[1].detail).toContain("does not exist");
    expect(results[2].detail).toContain("HITL or blocked");
    expect(results[3].detail).toContain("HITL or blocked");
    expect(results[4].detail).toContain("closed");
    expect(results[5].detail).toContain("unable to load issue");
  });

  test("a repeated invocation skips an already-launched issue", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo"]);
    const reference = issue("sample/repo", 11);
    const issues = new Map([["sample/repo#11", { title: "Repeated launch", state: "open", labels: ["ready-for-agent"] }]]);
    const harness = makeAdapter(repositories, { issues });
    const deps = dependencies(harness);

    const first = launchIssues(options([reference]), repositories, deps);
    const second = launchIssues(options([reference]), repositories, deps);

    expect(first[0].status).toBe("started");
    expect(second[0].status).toBe("skipped");
    expect(second[0].detail).toContain("worktree already exists");
    expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(1);
    expect(harness.calls.filter((call) => call.startsWith("deliverInitialPrompt"))).toHaveLength(1);
  });

  test("skips inactive worktrees for a retitled issue by stable issue number", () => {
    for (const branch of ["11-old-title", "issue-11"]) {
      const root = sandbox();
      const repositories = setupRepos(root, ["sample/repo"]);
      const repositoryPath = repositories.get("sample/repo")!;
      const reference = issue("sample/repo", 11);
      const issues = new Map([["sample/repo#11", { title: "New title", state: "open", labels: ["ready-for-agent"] }]]);
      const worktrees = new Map([[repositoryPath, [{ path: join(root, "worktrees", branch), branch, workspaceId: "w0" }]]]);
      const harness = makeAdapter(repositories, { issues, worktrees });

      const results = launchIssues(options([reference]), repositories, dependencies(harness));

      expect(results[0].status).toBe("skipped");
      expect(results[0].detail).toContain("worktree already exists");
      expect(harness.calls.filter((call) => call.startsWith("createWorktree"))).toHaveLength(0);
    }
  });

  test("skips active same-repository lanes and duplicate issue inputs", () => {
    const root = sandbox();
    const repositories = setupRepos(root, ["sample/repo"]);
    const reference = issue("sample/repo", 9);
    const repositoryPath = repositories.get("sample/repo")!;
    const agents: AgentDetails[] = [{ name: "other", state: "working", cwd: repositoryPath, paneId: "w1:p1", kind: "crush" }];
    const harness = makeAdapter(repositories, {
      agents,
      issues: new Map([["sample/repo#9", { title: "One", state: "open", labels: ["ready-for-agent"] }]]),
    });

    const results = launchIssues(options([reference, reference]), repositories, dependencies(harness));

    expect(results.map(({ status }) => status)).toEqual(["skipped", "skipped"]);
    expect(results[0].detail).toContain("another lane");
    expect(results[1].detail).toContain("duplicate issue argument");
  });

  test("refuses initial prompt delivery to panes whose Crush was not started here", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const adapter = createLaunchAdapter((command, args) => {
      calls.push({ command, args });
      return "{}";
    });

    expect(() => adapter.deliverInitialPrompt("w9:p1", "Implement issue")).toThrow(/Crush was not started by this launch invocation/);
    expect(calls).toEqual([]);
  });

  test("rejects invalid Herdr agent names before rename", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const adapter = createLaunchAdapter((command, args) => {
      calls.push({ command, args });
      return "{}";
    });

    expect(() => adapter.renameAgent("w1:p1", "Invalid_Name")).toThrow(/invalid Herdr agent name/);
    expect(() => adapter.createWorktree("/repo", "1-test", "a".repeat(40), "#1 Invalid title")).toThrow(/invalid Herdr workspace label/);
    expect(calls).toEqual([]);
  });

  test("Herdr adapter starts Crush and delivers the initial prompt through its idle pane", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runner = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === "herdr" && args[0] === "agent" && args[1] === "list") return JSON.stringify({ result: { agents: [{ name: "crush", state: "idle", agent: "crush", pane_id: "w1:p1", cwd: "worktree-root" }] } });
      if (command === "herdr" && args[0] === "agent" && args[1] === "wait") return JSON.stringify({ agent: { state: args[4] } });
      return "{}";
    };
    const adapter = createLaunchAdapter(runner);
    const worktree: CreatedWorktree = { path: "worktree-root", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };

    adapter.startCrush(worktree);
    expect(adapter.waitForCrush("w1:p1", 500).kind).toBe("crush");
    adapter.renameAgent("w1:p1", "lane-sample-repo-10");
    expect(adapter.deliverInitialPrompt("w1:p1", "Implement issue")).toEqual({ state: "working" });
    expect(() => adapter.deliverInitialPrompt("w1:p1", "Do more work")).toThrow(/Crush was not started by this launch invocation/);

    expect(calls.map(({ args }) => args)).toEqual([
      ["pane", "run", "w1:p1", "crush"],
      ["agent", "list"],
      ["agent", "rename", "w1:p1", "lane-sample-repo-10"],
      ["agent", "wait", "w1:p1", "--until", "idle", "--until", "blocked", "--timeout", "120000"],
      ["pane", "send-text", "w1:p1", "Implement issue"],
      ["pane", "send-keys", "w1:p1", "enter"],
      ["agent", "wait", "w1:p1", "--until", "working", "--timeout", "120000"],
    ]);
    expect(calls.some(({ args }) => args[0] === "agent" && args[1] === "prompt")).toBe(false);
    expect(calls.some(({ args }) => args.includes("--env") || args.some((arg) => arg.startsWith("HERDR_")))).toBe(false);
  });

  test("does not send pane input when the fresh Crush pane is blocked at idle wait", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const runner = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === "herdr" && args[0] === "agent" && args[1] === "list") return JSON.stringify({ result: { agents: [{ name: "crush", state: "idle", agent: "crush", pane_id: "w1:p1", cwd: "worktree-root" }] } });
      if (command === "herdr" && args[0] === "agent" && args[1] === "wait") return JSON.stringify({ agent: { state: "blocked" } });
      return "{}";
    };
    const adapter = createLaunchAdapter(runner);
    const worktree: CreatedWorktree = { path: "worktree-root", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };

    adapter.startCrush(worktree);
    adapter.renameAgent("w1:p1", "lane-sample-repo-10");
    expect(() => adapter.deliverInitialPrompt("w1:p1", "Implement issue")).toThrow(/blocked on pane w1:p1/);
    expect(calls.some(({ args }) => args[0] === "pane" && args[1] === "send-text")).toBe(false);
    expect(calls.some(({ args }) => args[0] === "pane" && args[1] === "send-keys")).toBe(false);
  });
});
