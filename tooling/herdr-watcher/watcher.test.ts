import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configuredRepositories,
  governingIssueIsHitl,
  parseSnapshot,
  dispatchTarget,
  readHerdrSnapshot,
  notificationCandidate,
  pullRequestDecision,
  reconcile,
  runWatcher,
  validateConfig,
  watch,
  watchedRepositories,
  type CommandResult,
  type CommandRunner,
  type WatcherConfig,
  type WatcherDependencies,
} from "./watcher";
import type { Comment, Verdict } from "../lib/verdict";

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PREVIOUS_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MIDDLE_SHA = "cccccccccccccccccccccccccccccccccccccccc";
const REVIEWER_LOGINS = ["review-bot"];
const REPOSITORY = "acme/repo";
const PULL_REQUEST_URL = "https://github.com/acme/repo/pull/98";
const CONFIG: WatcherConfig = {
  repositories: [REPOSITORY],
  reviewer_logins: REVIEWER_LOGINS,
  refresh_interval_seconds: 15,
};

let temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories = [];
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tracer-watcher-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function makeComment(verdict: Verdict, options: { headSha?: string; author?: string; round?: number; createdAt?: string; body?: string; id?: number } = {}): Comment {
  const headSha = options.headSha ?? HEAD_SHA;
  const nextAction = verdict === "needs-fix"
    ? `from-pr-review ${PULL_REQUEST_URL}`
    : verdict === "merge-candidate"
      ? `gh pr merge 98 --squash --match-head-commit ${headSha}`
      : verdict === "needs-human"
        ? "gh pr view 98 --web"
        : "gh pr checks 98";
  return {
    ...(options.id === undefined ? {} : { id: options.id }),
    author: options.author === undefined ? { login: "review-bot" } : { login: options.author },
    body: options.body ?? `## review-gate: ${verdict}\nhead-sha: ${headSha}\nreview-round: ${options.round ?? 0}\nreviewed-files: 1\nblocking-set: ${verdict === "needs-fix" ? "src/api.ts" : ""}\nnext-action: ${nextAction}\n`,
    createdAt: options.createdAt ?? "2026-11-15T00:00:00Z",
  };
}

function makePullRequest(overrides: Partial<Parameters<typeof pullRequestDecision>[1]> = {}) {
  return {
    number: 98,
    state: "OPEN" as const,
    title: "Update API behavior",
    url: PULL_REQUEST_URL,
    baseRefName: "main",
    headRefName: "feature/api-update",
    headRefOid: HEAD_SHA,
    labels: [{ name: "gate:needs-fix" }],
    closingIssuesReferences: [{ number: 77 }],
    ...overrides,
  };
}

function worktreeSnapshot(headRefName = "feature/api-update", worktrees = [{ path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" }], panes = [{ pane_id: "w1:p1", workspace_id: "w1", cwd: "/repo", label: "shell" }]) {
  return {
    protocol: 22,
    workspaces: [{ workspace_id: "w1", worktree: { repo_root: "/repo", checkout_path: "/repo", repo_key: "github.com/acme/repo.git", repo_name: "repo" } }],
    panes,
    agents: [],
    worktrees,
  };
}

function result(stdout = "", status = 0, stderr = ""): CommandResult {
  return { stdout, status, stderr };
}

function commentApi(comments: Comment[]): string {
  return JSON.stringify([comments.map((comment) => ({
    user: comment.author ? { login: comment.author.login } : null,
    body: comment.body,
    created_at: comment.createdAt,
  }))]);
}

function harness(options: { pr?: ReturnType<typeof makePullRequest>; prAtView?: (viewCount: number, initial: ReturnType<typeof makePullRequest>) => ReturnType<typeof makePullRequest>; comments?: Comment[]; issue?: Record<string, unknown>; failGithub?: boolean; checkEvidence?: "green" | "failed" | "missing" | "pending" | "unavailable"; worktrees?: { path: string; branch: string; open_workspace_id: string }[]; workspaces?: { workspace_id: string; worktree: { repo_root: string; checkout_path: string; repo_key: string; repo_name: string } }[] } = {}) {
  const directory = temporaryDirectory();
  const configDirectory = join(directory, "config");
  const stateDirectory = join(directory, "state");
  const configFile = join(configDirectory, "config.toml");
  const pr = options.pr ?? makePullRequest();
  const comments = options.comments ?? [makeComment("needs-fix")];
  mkdirSync(configDirectory, { recursive: true });
  mkdirSync(stateDirectory, { recursive: true });
  writeFileSync(configFile, `repositories = ["${REPOSITORY}"]\nreviewer_logins = ["review-bot"]\nrefresh_interval_seconds = 15\n`);
  const environment = {
    HERDR_ENV: "1",
    HERDR_BIN_PATH: "herdr-test",
    HERDR_PLUGIN_ID: "tracer.review-gate-watcher",
    TRACER_REVIEWER_LOGINS: "review-bot",
    HERDR_PLUGIN_CONFIG_DIR: configDirectory,
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
  } as NodeJS.ProcessEnv;
  const calls: { executable: string; args: string[] }[] = [];
  const logs: string[] = [];
  const runner: CommandRunner = (executable, args) => {
    calls.push({ executable, args });
    if (executable === "gh" && (options.failGithub || options.checkEvidence === "unavailable" && args[0] === "api" && args.at(-1)?.includes("/branches/"))) return result("", 1, "GitHub unavailable");
    if (executable === "herdr-test" && args[0] === "context" && args[1] === "list") return result(JSON.stringify({ result: { contexts: [{ plugin_id: "tracer.review-gate-watcher", directories: [{ path: configDirectory }, { path: stateDirectory }] }] } }));
    if (executable === "herdr-test" && args[0] === "api" && args[1] === "snapshot") {
      return result(JSON.stringify({ result: { type: "session_snapshot", snapshot: { protocol: 22, workspaces: options.workspaces ?? [{ workspace_id: "w1", worktree: { repo_root: "/repo", checkout_path: "/repo", repo_key: "github.com/acme/repo.git", repo_name: "repo" } }], panes: [{ pane_id: "w1:p1", workspace_id: "w1", cwd: "/repo", label: "shell" }], agents: [] } } }));
    }
    if (executable === "herdr-test" && args[0] === "plugin" && args[1] === "list") {
      return result(JSON.stringify({ result: { plugins: [{ plugin_id: "tracer.review-gate-watcher", enabled: true }] } }));
    }
    if (executable === "herdr-test" && args[0] === "notification") return result(JSON.stringify({ result: { shown: true } }));
    if (executable === "herdr-test" && args[0] === "plugin" && args[1] === "config-dir") return result(`${join(configDirectory, "plugin")}\n`);
    if (executable === "herdr-test" && args[0] === "worktree" && args[1] === "list") {
      const workspaceId = args.includes("/repo-copy") ? "w2" : "w1";
      return result(JSON.stringify({ result: { worktrees: options.worktrees ?? [{ path: workspaceId === "w2" ? "/repo-copy" : "/repo", branch: "feature/api-update", open_workspace_id: workspaceId }] } }));
    }
    if (executable === "herdr-test" && args[0] === "pane" && args[1] === "process-info") {
      const [paneIndex] = args.indexOf("--pane") >= 0 ? [args.indexOf("--pane") + 1] : [0];
      return result(JSON.stringify({ result: { foreground_processes: args[paneIndex] === "w1:p1" ? [{ pid: 42, name: "bash", argv: ["bash"], cwd: "/repo" }] : [] } }));
    }
    if (executable === "herdr-test" && args[0] === "pane" && args[1] === "split") return result(JSON.stringify({ result: { pane: { pane_id: "w1:p2", workspace_id: "w1" } } }));
    if (executable === "herdr-test" && args[0] === "pane" && args[1] === "rename") return result(JSON.stringify({ result: { renamed: true } }));
    if (executable === "herdr-test" && args[0] === "pane" && args[1] === "run") return result(JSON.stringify({ result: { started: true } }));
    if (executable === "git" && args.at(-3) === "remote" && args.at(-2) === "get-url") return result("https://github.com/acme/repo.git\n");
    if (executable === "git" && args.at(-2) === "branch" && args.at(-1) === "--show-current") return result("feature/api-update\n");
    if (executable === "git" && args.at(-3) === "rev-parse" && args.at(-2) === "--verify") return result(`${pr.headRefOid}\n`);
    if (executable === "git" && args.at(-1) === "--porcelain") return result("");
    if (executable !== "gh") return result("", 1, "unexpected command");
    if (args[0] === "pr" && args[1] === "list") return result(JSON.stringify([pr]));
    if (args[0] === "pr" && args[1] === "view") {
      const viewCount = calls.filter((call) => call.executable === "gh" && call.args[0] === "pr" && call.args[1] === "view").length;
      const observed = options.prAtView?.(viewCount, pr) ?? pr;
      return result(JSON.stringify(observed));
    }
    if (args[0] === "issue" && args[1] === "view") return result(JSON.stringify(options.issue ?? {
      state: "OPEN",
      title: "Improve the API",
      body: "Autonomy: AFK-safe",
      labels: [],
    }));
    if (args[0] === "api" && args[1].includes("/dependencies/blocked_by")) return result(JSON.stringify([[]]));
    if (args[0] === "api" && args.at(-1)?.includes("/rules/branches/")) return result(JSON.stringify([[]]));
    if (args[0] === "api" && args.at(-1)?.includes("/branches/main")) {
      return result(JSON.stringify({ protected: true, protection: { required_status_checks: { contexts: [], checks: [{ context: "test", app_id: 15368 }, { context: "typecheck", app_id: 15368 }] } } }));
    }
    if (args[0] === "api" && args.at(-1)?.includes("/commits/") && args.at(-1)?.includes("/check-runs")) {
      if (options.checkEvidence === "missing") return result(JSON.stringify([{ check_runs: [] }]));
      const conclusion = options.checkEvidence === "failed" ? "failure" : "success";
      const status = options.checkEvidence === "pending" ? "in_progress" : "completed";
      return result(JSON.stringify([{ check_runs: ["test", "typecheck"].map((name, index) => ({ app: { id: 15368 }, name, head_sha: pr.headRefOid, status, conclusion: status === "completed" ? conclusion : null, run_number: 1, run_attempt: 1, id: index + 1 })) }]));
    }
    if (args[0] === "api" && args.at(-1)?.includes("/commits/") && args.at(-1)?.includes("/statuses")) return result(JSON.stringify([[]]));
    if (args[0] === "api" && args[1].endsWith("/comments")) return result(commentApi(comments));
    if (args[0] === "api" && args[1].includes("/compare/")) {
      return result(JSON.stringify([{ status: "ahead", ahead_by: 1, files: [{ filename: "src/api.ts" }] }]));
    }
    return result("", 1, `unexpected GitHub args: ${args.join(" ")}`);
  };
  const snapshot = async () => ({ ...worktreeSnapshot(undefined, options.worktrees), workspaces: options.workspaces ?? worktreeSnapshot().workspaces });
  const dependencies: WatcherDependencies = { commandRunner: runner, snapshot, logger: (message) => logs.push(message) };
  return { directory, configDirectory, configFile, stateDirectory, environment, calls, logs, runner, dependencies, pr, comments };
}

describe("validateConfig", () => {
  test("normalizes reviewer logins and validates unique watched repositories", () => {
    expect(validateConfig({ repositories: [REPOSITORY], reviewer_logins: [" Review-Bot "], refresh_interval_seconds: 30 })).toEqual({
      repositories: [REPOSITORY],
      reviewer_logins: ["review-bot"],
      refresh_interval_seconds: 30,
    });
    expect(() => validateConfig({ repositories: [], reviewer_logins: REVIEWER_LOGINS })).toThrow("non-empty");
    expect(() => validateConfig({ repositories: [REPOSITORY, "ACME/REPO"], reviewer_logins: REVIEWER_LOGINS })).toThrow("unique");
    expect(() => validateConfig({ repositories: [REPOSITORY], reviewer_logins: [" "] })).toThrow("reviewer_logins");
    expect(() => validateConfig({ repositories: ["not-a-repository"], reviewer_logins: REVIEWER_LOGINS })).toThrow("owner/repo");
    expect(() => validateConfig({ repositories: [REPOSITORY], reviewer_logins: REVIEWER_LOGINS, refresh_interval_seconds: 1 })).toThrow("refresh_interval_seconds");
    const testCase = harness();
    testCase.environment.TRACER_REVIEWER_LOGINS = "Review-Bot, trusted-reviewer";
    expect(configuredRepositories(testCase.environment).reviewer_logins).toEqual(["review-bot"]);
    delete testCase.environment.TRACER_REVIEWER_LOGINS;
    expect(() => configuredRepositories(testCase.environment)).toThrow("TRACER_REVIEWER_LOGINS");
  });
});

describe("Herdr snapshot and watched repositories", () => {
  test("accepts the Herdr 0.9.5 snapshot envelope and fails closed on unsupported protocol", () => {
    expect(parseSnapshot(JSON.stringify({ result: { type: "session_snapshot", snapshot: { protocol: 22, workspaces: [], panes: [], agents: [] } } }))).toMatchObject({ protocol: 22 });
    expect(() => parseSnapshot(JSON.stringify({ result: { type: "session_snapshot", snapshot: { protocol: 21, workspaces: [], panes: [], agents: [] } } }))).toThrow("unsupported");
  });

  test("watches only repositories represented by one live Herdr workspace and rejects ambiguity", async () => {
    const snapshot = {
      protocol: 22,
      workspaces: [{ worktree: { repo_root: "/repo", checkout_path: "/repo", repo_key: "github.com/acme/repo.git", repo_name: "repo" } }],
      panes: [],
      agents: [],
    };
    const commandRunner: CommandRunner = (_executable, args) => result(args[2] === "/repo-copy" ? "git@github.com:acme/repo.git\n" : "https://github.com/acme/repo.git\n");
    expect(watchedRepositories(snapshot, CONFIG, commandRunner)).toEqual([{ repository: REPOSITORY, repositoryRoots: ["/repo"] }]);
    expect(watchedRepositories({ ...snapshot, workspaces: [] }, CONFIG, commandRunner)).toEqual([]);
    expect(watchedRepositories({ ...snapshot, workspaces: [...snapshot.workspaces, { worktree: { ...snapshot.workspaces[0].worktree, checkout_path: "/repo-copy", repo_root: "/repo" } }] }, CONFIG, commandRunner)).toHaveLength(1);
    const noActivity = harness();
    await reconcile(noActivity.environment, { ...noActivity.dependencies, snapshot: async () => ({ protocol: 22, workspaces: [], panes: [], agents: [] }) });
    expect(noActivity.calls.some(({ executable, args }) => executable === "gh" && args[0] === "pr")).toBe(false);
  });

  test("reads a snapshot from the live Herdr CLI without opening another process", async () => {
    const snapshot = { protocol: 22, workspaces: [], panes: [], agents: [] };
    const live = await readHerdrSnapshot({ HERDR_BIN_PATH: "herdr-test" } as NodeJS.ProcessEnv, () => result(JSON.stringify({ result: { type: "session_snapshot", snapshot } })));
    expect(live).toEqual(snapshot);
  });
});

describe("governingIssueIsHitl", () => {
  test("stops for HITL labels, title markers, and explicit human autonomy", () => {
    expect(governingIssueIsHitl({ state: "OPEN", title: "[HITL] Change public behavior", body: "", labels: [] })).toBe(true);
    expect(governingIssueIsHitl({ state: "OPEN", title: "Human decision", body: "Autonomy: needs human", labels: [] })).toBe(true);
    expect(governingIssueIsHitl({ state: "OPEN", title: "Task", body: "", labels: [{ name: "needs-human" }] })).toBe(true);
  });

  test("does not mistake an AFK-safe issue for human-owned work", () => {
    expect(governingIssueIsHitl({ state: "OPEN", title: "Task", body: "Autonomy: AFK-safe", labels: [{ name: "ready-for-agent" }] })).toBe(false);
  });

  test("fails closed on missing, unknown, and hyphenated human autonomy declarations", () => {
    expect(governingIssueIsHitl({ state: "OPEN", title: "Task", body: "", labels: [] })).toBe(true);
    expect(governingIssueIsHitl({ state: "OPEN", title: "Task", body: "Autonomy: undecided", labels: [] })).toBe(true);
    expect(governingIssueIsHitl({ state: "OPEN", title: "Task", body: "Autonomy: needs-human", labels: [] })).toBe(true);
  });
});

describe("pullRequestDecision and notificationCandidate", () => {
  test("reuses the shared current-head eligibility decision for needs-fix", () => {
    const decision = pullRequestDecision(REPOSITORY, makePullRequest(), [makeComment("needs-fix")], REVIEWER_LOGINS, () => result());
    expect(decision).toMatchObject({ kind: "dispatch", verdict: { verdict: "needs-fix", headSha: HEAD_SHA } });
    expect(notificationCandidate(REPOSITORY, makePullRequest(), decision)).toEqual({
      key: `${REPOSITORY}#98:${HEAD_SHA}:needs-fix`,
      title: `Review Gate needs a fix: ${REPOSITORY}#98`,
      body: `${PULL_REQUEST_URL}\nDispatching from-pr-review in the owning Herdr workspace.`,
      verdict: "needs-fix",
    });
  });

  test("notifies needs-human with the exact verdict next action", () => {
    const pr = makePullRequest({ labels: [{ name: "gate:needs-human" }] });
    const decision = pullRequestDecision(REPOSITORY, pr, [makeComment("needs-human")], REVIEWER_LOGINS, () => result());
    expect(notificationCandidate(REPOSITORY, pr, decision)?.body).toBe(`${PULL_REQUEST_URL}\nNext action: gh pr view 98 --web`);
  });

  test("fails closed when a malformed trusted marker is newer than a conforming needs-fix verdict", () => {
    const valid = makeComment("needs-fix", { createdAt: "2026-11-15T00:00:00Z" });
    const malformed = makeComment("needs-fix", { body: "## review-gate: needs-fix\nhead-sha: invalid\n", createdAt: "2026-11-16T00:00:00Z" });
    const decision = pullRequestDecision(REPOSITORY, makePullRequest(), [valid, malformed], REVIEWER_LOGINS, () => result());
    expect(decision).toMatchObject({ kind: "stop", reason: "malformed-verdict" });
    expect(notificationCandidate(REPOSITORY, makePullRequest(), decision)).toBeNull();
  });

  test.each([
    ["stale SHA", makeComment("needs-fix", { headSha: PREVIOUS_SHA })],
    ["untrusted author", makeComment("needs-fix", { author: "unknown-reviewer" })],
    ["malformed marker", makeComment("needs-fix", { body: `## review-gate: malformed`, createdAt: "2026-11-16T00:00:00Z" })],
  ])("fails closed on %s", (_label, comment) => {
    const decision = pullRequestDecision(REPOSITORY, makePullRequest(), [comment], REVIEWER_LOGINS, () => result());
    expect(decision.kind).toBe("stop");
    expect(notificationCandidate(REPOSITORY, makePullRequest(), decision)).toBeNull();
  });

  test.each([
    ["missing workspace", []],
    ["ambiguous workspace", [
      { path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" },
      { path: "/repo-copy", branch: "feature/api-update", open_workspace_id: "w2" },
    ]],
  ])("fails closed on %s", async (_reason, worktrees) => {
    const testCase = harness({
      worktrees,
      ...(worktrees.length === 2 ? { workspaces: [
        { workspace_id: "w1", worktree: { repo_root: "/repo", checkout_path: "/repo", repo_key: "github.com/acme/repo.git", repo_name: "repo" } },
        { workspace_id: "w2", worktree: { repo_root: "/repo", checkout_path: "/repo-copy", repo_key: "github.com/acme/repo.git", repo_name: "repo" } },
      ] } : {}),
    });
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(testCase.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toBe(true);
  });

  test("fails closed on missing allowlist and disagreement between labels and verdict", () => {
    expect(pullRequestDecision(REPOSITORY, makePullRequest(), [makeComment("needs-fix")], [], () => result())).toMatchObject({ kind: "stop", reason: "missing-allowlist" });
    const mismatched = makePullRequest({ labels: [{ name: "gate:needs-human" }] });
    expect(pullRequestDecision(REPOSITORY, mismatched, [makeComment("needs-fix")], REVIEWER_LOGINS, () => result())).toMatchObject({ kind: "stop", reason: "verdict-label-mismatch" });
  });

  test("stops actionable needs-fix at the corrective-round circuit breaker", () => {
    const comments = [
      makeComment("needs-fix", { headSha: PREVIOUS_SHA, round: 0, createdAt: "2026-11-10T00:00:00Z", body: `## review-gate: needs-fix\nhead-sha: ${PREVIOUS_SHA}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nrebaseline: yes\nnext-action: from-pr-review ${PULL_REQUEST_URL}\n` }),
      makeComment("needs-fix", { headSha: MIDDLE_SHA, round: 1, createdAt: "2026-11-11T00:00:00Z", body: `## review-gate: needs-fix\nhead-sha: ${MIDDLE_SHA}\nreview-round: 1\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review ${PULL_REQUEST_URL}\n` }),
      makeComment("needs-fix", { headSha: "dddddddddddddddddddddddddddddddddddddddd", round: 2, createdAt: "2026-11-12T00:00:00Z", body: `## review-gate: needs-fix\nhead-sha: dddddddddddddddddddddddddddddddddddddddd\nreview-round: 2\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review ${PULL_REQUEST_URL}\n` }),
      makeComment("needs-fix", { round: 3, createdAt: "2026-11-13T00:00:00Z", body: `## review-gate: needs-fix\nhead-sha: ${HEAD_SHA}\nreview-round: 3\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review ${PULL_REQUEST_URL}\n` }),
    ];
    const comparison = JSON.stringify([{ status: "ahead", ahead_by: 1, files: [{ filename: "src/api.ts" }] }]);
    const comparisons = new Map([
      [`repos/${REPOSITORY}/compare/${PREVIOUS_SHA}...${MIDDLE_SHA}`, comparison],
      [`repos/${REPOSITORY}/compare/${MIDDLE_SHA}...dddddddddddddddddddddddddddddddddddddddd`, comparison],
      [`repos/${REPOSITORY}/compare/dddddddddddddddddddddddddddddddddddddddd...${HEAD_SHA}`, comparison],
    ]);
    const runner: CommandRunner = (_executable, args) => result(comparisons.get(args[1]) ?? "[]");
    const decision = pullRequestDecision(REPOSITORY, makePullRequest(), comments, REVIEWER_LOGINS, runner);
    expect(decision).toMatchObject({ kind: "stop", reason: "circuit-breaker" });
  });
});

describe("reconcile", () => {
  test("reconciles duplicate and ambiguous worktree ownership by refusing a new dispatch", async () => {
    const duplicateWorktrees = [
      { path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" },
      { path: "/repo-copy", branch: "feature/api-update", open_workspace_id: "w2" },
    ];
    const testCase = harness({ worktrees: duplicateWorktrees, workspaces: [
      { workspace_id: "w1", worktree: { repo_root: "/repo", checkout_path: "/repo", repo_key: "github.com/acme/repo.git", repo_name: "repo" } },
      { workspace_id: "w2", worktree: { repo_root: "/repo", checkout_path: "/repo-copy", repo_key: "github.com/acme/repo.git", repo_name: "repo" } },
    ] });
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
  });

  test("fails closed when Herdr or current issue state is unavailable before dispatch", async () => {
    const herdrUnavailable = harness();
    const herdrRunner = herdrUnavailable.runner;
    const failingHerdr: CommandRunner = (executable, args) => executable === "herdr-test" && args[0] === "api" && args[1] === "snapshot"
      ? result("Herdr unavailable", 1)
      : herdrRunner(executable, args);
    await reconcile(herdrUnavailable.environment, { ...herdrUnavailable.dependencies, commandRunner: failingHerdr });
    expect(herdrUnavailable.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    const issueUnavailable = harness();
    const issueRunner: CommandRunner = (executable, args) => executable === "gh" && args[0] === "api" && args[1].includes("/dependencies/blocked_by")
      ? result("GitHub unavailable", 1)
      : issueUnavailable.runner(executable, args);
    await reconcile(issueUnavailable.environment, { ...issueUnavailable.dependencies, commandRunner: issueRunner });
    expect(issueUnavailable.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
  });

  test("leaves an idempotency reservation when Herdr fails after reservation", async () => {
    const testCase = harness();
    const originalRunner = testCase.dependencies.commandRunner as CommandRunner;
    const failure: CommandRunner = (executable, args) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split"
      ? result("pane split failed", 1)
      : originalRunner(executable, args);
    const failedDependencies = { ...testCase.dependencies, commandRunner: failure };
    await reconcile(testCase.environment, failedDependencies);
    const dispatched = JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8")).dispatched;
    expect(dispatched).toEqual([`${REPOSITORY}#98:${HEAD_SHA}:needs-fix`]);
    await reconcile(testCase.environment, testCase.dependencies);
    expect((failedDependencies.commandRunner as CommandRunner)).toBe(failure);
    expect(JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8")).dispatched).toEqual(dispatched);
  });

  test("dispatches one needs-fix run to the unique owning Herdr workspace", async () => {
    const testCase = harness();
    await reconcile(testCase.environment, testCase.dependencies);
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.logs).toEqual([]);
    expect(testCase.calls.filter(({ executable, args }) => executable === "git" && args.at(-1) === "--porcelain")).toHaveLength(4);
    const commands = testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane");
    expect(commands.map(({ args }) => args[1])).toEqual(["process-info", "process-info", "split", "rename", "run"]);
    expect(commands.find(({ args }) => args[1] === "split")?.args).toContain("w1:p1");
    const run = commands.find(({ args }) => args[1] === "run")?.args.at(-1) ?? "";
    expect(run).toContain("--cwd '/repo'");
    expect(run).toContain("crush run --cwd '/repo' 'I am explicitly asking you to commit and push in this run: commit after each green step, push to the branch, update the PR with gh. Don'\\''t ask again.");
    expect(run).toContain(PULL_REQUEST_URL);
    expect(run).toContain("w1");
    expect(run).toContain(HEAD_SHA);
    expect(run).toContain(`from-pr-review ${PULL_REQUEST_URL}`);
    expect(run).toContain(`@review-gate ${PULL_REQUEST_URL}`);
    expect(run.indexOf(`@review-gate ${PULL_REQUEST_URL}`)).toBeGreaterThan(run.indexOf(`from-pr-review ${PULL_REQUEST_URL}`));
    expect(run).not.toContain("gh pr merge");
    expect(JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8"))).toEqual({ notified: [], dispatched: [`${REPOSITORY}#98:${HEAD_SHA}:needs-fix`] });
  });

  test.each([
    ["failed", { checkEvidence: "failed" as const }],
    ["missing", { checkEvidence: "missing" as const }],
    ["pending", { checkEvidence: "pending" as const }],
    ["unavailable", { checkEvidence: "unavailable" as const }],
  ])("stops before pane creation when required checks are %s", async (_state, options) => {
    const testCase = harness(options);
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(testCase.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification" && args[2] === `Review Gate needs-fix dispatch stopped: ${REPOSITORY}#98`)).toBe(true);
  });

  test.each([
    { scenario: "failed", conclusion: "failure", dispatch: false },
    { scenario: "missing", dispatch: false },
    { scenario: "wrong app", conclusion: "success", appId: 15368, dispatch: false },
    { scenario: "successful", conclusion: "success", dispatch: true },
    { scenario: "successful without classic protection", conclusion: "success", rulesOnly: true, dispatch: true },
    { scenario: "unavailable rules", dispatch: false },
    { scenario: "malformed rules", dispatch: false },
  ])("enforces effective target-branch checks: $scenario", async ({ scenario, conclusion, appId, rulesOnly, dispatch }) => {
    const testCase = harness();
    const commandRunner: CommandRunner = (executable, args) => {
      if (executable === "gh" && args[0] === "api") {
        const path = args.at(-1);
        if (path?.includes("/rules/branches/main")) {
          if (scenario === "unavailable rules") return result("", 1, "Rules service unavailable");
          return result(JSON.stringify([[{ type: "required_status_checks", parameters: { required_status_checks: scenario === "malformed rules" ? [{ integration_id: 42 }] : [{ context: "deploy", integration_id: 42 }] } }]]));
        }
        if (rulesOnly && path?.endsWith("/branches/main")) return result(JSON.stringify({ protected: true, protection: { enabled: false } }));
        if (path?.includes("/check-runs") && conclusion) {
          const pages = JSON.parse(testCase.runner(executable, args).stdout);
          pages[0].check_runs.push({ app: { id: appId ?? 42 }, name: "deploy", head_sha: HEAD_SHA, status: "completed", conclusion });
          return result(JSON.stringify(pages));
        }
      }
      return testCase.runner(executable, args);
    };
    await reconcile(testCase.environment, { ...testCase.dependencies, commandRunner });
    const paneActions = testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && ["split", "run"].includes(args[1]));
    expect(paneActions.map(({ args }) => args[1])).toEqual(dispatch ? ["split", "run"] : []);
    if (!dispatch) expect(testCase.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification" && args[2]?.includes("dispatch stopped"))).toBe(true);
  });

  test("sends the needs-human next-action once without dispatch", async () => {
    const testCase = harness({ pr: makePullRequest({ labels: [{ name: "gate:needs-human" }] }), comments: [makeComment("needs-human")] });
    await reconcile(testCase.environment, testCase.dependencies);
    const notice = testCase.calls.find(({ executable, args }) => executable === "herdr-test" && args[0] === "notification");
    expect(notice?.args).toContain(`${PULL_REQUEST_URL}\nNext action: gh pr view 98 --web`);
  });

  test("sends a needs-human next-action when needs-fix was already dispatched on the same head", async () => {
    const testCase = harness({ pr: makePullRequest({ labels: [{ name: "gate:needs-human" }] }), comments: [makeComment("needs-human")] });
    writeFileSync(join(testCase.stateDirectory, "notified.json"), JSON.stringify({ notified: [], dispatched: [`${REPOSITORY}#98:${HEAD_SHA}:needs-fix`] }));
    await reconcile(testCase.environment, testCase.dependencies);
    await reconcile(testCase.environment, testCase.dependencies);
    const notices = testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification");
    expect(notices).toHaveLength(1);
    expect(notices[0].args).toContain(`${PULL_REQUEST_URL}\nNext action: gh pr view 98 --web`);
  });

  test.each([
    { scenario: "at initial read", hitlOnRead: 1 },
    { scenario: "at the first notification recheck", hitlOnRead: 2 },
    { scenario: "at the final notification recheck", hitlOnRead: 3 },
    { scenario: "after the corrective-round circuit breaker", hitlOnRead: 1, circuitBreaker: true },
  ])("sends the exact needs-human notice once without dispatch when the governing issue is HITL $scenario", async ({ hitlOnRead, circuitBreaker }) => {
    const nextAction = "gh pr view 98 --web";
    const history = circuitBreaker ? [PREVIOUS_SHA, MIDDLE_SHA, "dddddddddddddddddddddddddddddddddddddddd"].map((headSha, round) =>
      makeComment("needs-fix", { headSha, round, createdAt: `2026-11-1${round}T00:00:00Z` })) : [];
    const testCase = harness({
      pr: makePullRequest({ labels: [{ name: "gate:needs-human" }] }),
      comments: [...history, makeComment("needs-human", {
        body: `## review-gate: needs-human\nhead-sha: ${HEAD_SHA}\nreview-round: ${history.length}\nreviewed-files: 1\nblocking-set:\nnext-action: ${nextAction}\n`,
      })],
    });
    let issueReads = 0;
    const commandRunner: CommandRunner = (executable, args) => {
      if (executable === "gh" && args[0] === "issue" && args[1] === "view" && ++issueReads >= hitlOnRead) {
        return result(JSON.stringify({ state: "OPEN", title: "[HITL] Improve the API", body: "Autonomy: AFK-safe", labels: [] }));
      }
      return testCase.runner(executable, args);
    };
    const dependencies = { ...testCase.dependencies, commandRunner };
    const notices = () => testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification");
    await reconcile(testCase.environment, dependencies);
    expect(issueReads).toBeGreaterThanOrEqual(hitlOnRead);
    expect(notices()).toHaveLength(1);
    expect(notices()[0].args).toContain(`${PULL_REQUEST_URL}\nNext action: ${nextAction}`);
    await reconcile(testCase.environment, dependencies);
    expect(notices()).toHaveLength(1);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && ["split", "run"].includes(args[1]))).toHaveLength(0);
  });

  test("notifies about HITL PR state without opening a fixer pane", async () => {
    const testCase = harness({ pr: makePullRequest({ labels: [{ name: "gate:needs-fix" }, { name: "HITL" }] }) });
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(testCase.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toBe(true);
  });

  test.each([
    ["closed", makePullRequest({ state: "CLOSED" })],
    ["title-only HITL", makePullRequest({ title: "[HITL] Update API behavior" })],
  ])("does not dispatch after the PR becomes %s during reconciliation", async (_transition, updated) => {
    const testCase = harness({ prAtView: (viewCount, pr) => viewCount >= 3 ? { ...pr, ...updated } : pr });
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
  });

  test("does not treat an idle pane with the fixer label as active work", async () => {
    const testCase = harness();
    const snapshot = async () => worktreeSnapshot("feature/api-update", [{ path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" }], [
      { pane_id: "w1:p1", workspace_id: "w1", cwd: "/repo", label: "shell" },
      { pane_id: "w1:p2", workspace_id: "w1", cwd: "/repo", label: "tracer-review-fix-98" },
    ]);
    await reconcile(testCase.environment, { ...testCase.dependencies, snapshot });
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(1);
  });

  test("dispatches a new head after the previous head's fixer exits", async () => {
    const nextHead = "dddddddddddddddddddddddddddddddddddddddd";
    const pr = makePullRequest({ headRefOid: nextHead });
    const testCase = harness({ pr, comments: [makeComment("needs-fix", { headSha: nextHead })] });
    const originalRunner = testCase.dependencies.commandRunner as CommandRunner;
    let previousFixerActive = true;
    const runner: CommandRunner = (executable, args) => {
      if (executable === "herdr-test" && args[0] === "pane" && args[1] === "process-info" && args.at(-1) === "w1:p1" && previousFixerActive) {
        return result(JSON.stringify({ result: { foreground_processes: [{ pid: 43, name: "crush", argv: ["crush", "run", `TRACER_DISPATCH:${REPOSITORY}#98:${HEAD_SHA}`], cwd: "/repo" }] } }));
      }
      return originalRunner(executable, args);
    };
    await reconcile(testCase.environment, { ...testCase.dependencies, commandRunner: runner });
    expect(JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8")).dispatched).toEqual([]);
    previousFixerActive = false;
    await reconcile(testCase.environment, { ...testCase.dependencies, commandRunner: runner });
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "run")).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8")).dispatched).toEqual([`${REPOSITORY}#98:${nextHead}:needs-fix`]);
  });

  test("stops on an actually running fixer command without creating another pane", async () => {
    const testCase = harness();
    const originalRunner = testCase.dependencies.commandRunner as CommandRunner;
    const activeRunner: CommandRunner = (executable, args) => {
      if (executable === "herdr-test" && args[0] === "pane" && args[1] === "process-info" && args.at(-1) === "w1:p2") {
        return result(JSON.stringify({ result: { foreground_processes: [{ pid: 43, name: "crush", argv: ["crush", "run", `from-pr-review ${PULL_REQUEST_URL}`], cwd: "/repo" }] } }));
      }
      return originalRunner(executable, args);
    };
    const snapshot = async () => worktreeSnapshot("feature/api-update", [{ path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" }], [
      { pane_id: "w1:p1", workspace_id: "w1", cwd: "/repo", label: "shell" },
      { pane_id: "w1:p2", workspace_id: "w1", cwd: "/repo", label: "tracer-review-fix-98" },
    ]);
    await reconcile(testCase.environment, { ...testCase.dependencies, commandRunner: activeRunner, snapshot });
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(testCase.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification" && args[2] === `Review Gate needs-fix dispatch stopped: ${REPOSITORY}#98`)).toBe(true);
  });

  test("notifies without creating a pane for missing or open blockers", async () => {
    const missingState = harness();
    const missingStateRunner = (missingState.dependencies.commandRunner as CommandRunner);
    const wrapped: CommandRunner = (executable, args) => {
      if (executable === "gh" && args[0] === "api" && args[1].includes("/dependencies/blocked_by")) return result("{}", 0);
      return missingStateRunner(executable, args);
    };
    const missingDependencies = { ...missingState.dependencies, commandRunner: wrapped };
    await reconcile(missingState.environment, missingDependencies);
    expect((missingDependencies.commandRunner as CommandRunner)).toBe(wrapped);
    expect(missingState.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    const blocked = harness();
    const blockedRunner: CommandRunner = (executable, args) => executable === "gh" && args[0] === "api" && args[1].includes("/dependencies/blocked_by")
      ? result(JSON.stringify([[{ state: "open", number: 76 }]]))
      : blocked.runner(executable, args);
    await reconcile(blocked.environment, { ...blocked.dependencies, commandRunner: blockedRunner });
    expect(blocked.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(blocked.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toBe(true);
  });

  test.each([
    ["closed", makePullRequest({ state: "CLOSED" })],
    ["title-only HITL", makePullRequest({ title: "[HITL] Update API behavior" })],
  ])("does not dispatch after the PR becomes %s during reconciliation", async (_transition, updated) => {
    const testCase = harness({ prAtView: (viewCount, pr) => viewCount >= 3 ? { ...pr, ...updated } : pr });
    await reconcile(testCase.environment, testCase.dependencies);
    expect(testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
  });

  test.each([
    { marker: "title", title: "[HITL] Change behavior", body: "Autonomy: AFK-safe", labels: [] },
    { marker: "label", title: "Change behavior", body: "Autonomy: AFK-safe", labels: [{ name: "HITL" }] },
    { marker: "autonomy", title: "Change behavior", body: "Autonomy: needs human", labels: [] },
  ])("notifies without dispatch for governing issue HITL by $marker", async ({ title, body, labels }) => {
    const hitlIssue = harness({ issue: { state: "OPEN", title, body, labels } });
    await reconcile(hitlIssue.environment, hitlIssue.dependencies);
    await reconcile(hitlIssue.environment, hitlIssue.dependencies);
    const notices = hitlIssue.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification");
    expect(notices).toHaveLength(1);
    expect(notices[0].args).toContain(`${PULL_REQUEST_URL}\nStopped without dispatching: governing issue #77 requires human input.\nNext action: gh issue view 77 --repo ${REPOSITORY} --web`);
    expect(hitlIssue.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && ["split", "run"].includes(args[1]))).toBe(false);
  });

  test("does not notify for a governing issue with no autonomy declaration", async () => {
    const undeclaredIssue = harness({ issue: { state: "OPEN", title: "Improve the API", body: "", labels: [] } });
    await reconcile(undeclaredIssue.environment, undeclaredIssue.dependencies);
    expect(undeclaredIssue.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toHaveLength(0);
  });

  test("does not notify when GitHub fails or Herdr is unavailable", async () => {
    const unavailableGithub = harness({ failGithub: true });
    await reconcile(unavailableGithub.environment, unavailableGithub.dependencies);
    expect(unavailableGithub.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toHaveLength(0);
    const unavailableHerdr = harness();
    const dependencies = { ...unavailableHerdr.dependencies, snapshot: async () => { throw new Error("Herdr unavailable"); } };
    await expect(reconcile(unavailableHerdr.environment, dependencies)).rejects.toThrow("Herdr unavailable");
    expect(unavailableHerdr.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toHaveLength(0);
  });

  test("notifies for blocked verdicts without creating a pane", async () => {
    const blocked = harness({ pr: makePullRequest({ labels: [{ name: "gate:blocked" }] }), comments: [makeComment("blocked")] });
    await reconcile(blocked.environment, blocked.dependencies);
    expect(blocked.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "split")).toHaveLength(0);
    expect(blocked.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "notification")).toBe(true);
  });

  test("retries failed blocked notification delivery and sends only one successful notice", async () => {
    const blocked = harness({ pr: makePullRequest({ labels: [{ name: "gate:blocked" }] }), comments: [makeComment("blocked")] });
    let failedDeliveries = 0;
    const commandRunner: CommandRunner = (executable, args) => {
      if (executable === "herdr-test" && args[0] === "notification") {
        failedDeliveries += 1;
        return result("", 1, "Herdr notification temporarily unavailable");
      }
      return blocked.runner(executable, args);
    };
    await reconcile(blocked.environment, { ...blocked.dependencies, commandRunner });
    await reconcile(blocked.environment, blocked.dependencies);
    await reconcile(blocked.environment, blocked.dependencies);
    expect(failedDeliveries).toBe(1);
    const notices = blocked.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "notification");
    expect(notices).toHaveLength(1);
    expect(notices[0].args).toContain(`${PULL_REQUEST_URL}\nNext action: gh pr checks 98`);
    expect(blocked.calls.some(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && ["split", "run"].includes(args[1]))).toBe(false);
  });

  test("does not duplicate the same head and verdict after a transient verdict change and return", async () => {
    const testCase = harness();
    await reconcile(testCase.environment, testCase.dependencies);
    const returnedHead = "cccccccccccccccccccccccccccccccccccccccc";
    const middleHead = "dddddddddddddddddddddddddddddddddddddddd";
    const oldestHead = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const originalRunner = testCase.dependencies.commandRunner as CommandRunner;
    let currentPr = testCase.pr;
    let commentHead = currentPr.headRefOid;
    const runner: CommandRunner = (executable, args) => {
      if (executable === "gh" && args[0] === "pr" && (args[1] === "list" || args[1] === "view")) return result(JSON.stringify(args[1] === "list" ? [currentPr] : currentPr));
      if (executable === "gh" && args[0] === "api" && args[1].includes("/dependencies/blocked_by")) return result(JSON.stringify([[]]));
      if (executable === "git" && args.at(-2) === "rev-parse" && args.at(-1) === "--verify") return result(`${currentPr.headRefOid}\n`);
      if (executable === "gh" && args[0] === "api" && args[1].endsWith("/comments")) {
        const history = commentHead === HEAD_SHA
          ? [makeComment("needs-fix", { headSha: oldestHead, createdAt: "2026-11-10T00:00:00Z", body: `## review-gate: needs-fix\nhead-sha: ${oldestHead}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nrebaseline: yes\nnext-action: from-pr-review ${PULL_REQUEST_URL}\n` }), makeComment("needs-fix", { headSha: middleHead, round: 1, createdAt: "2026-11-11T00:00:00Z" }), makeComment("needs-fix", { headSha: HEAD_SHA, round: 2 })]
          : [makeComment("needs-fix", { headSha: commentHead })];
        return result(commentApi(history));
      }
      if (executable === "gh" && args[0] === "api" && args[1].includes("/compare/")) {
        return result(JSON.stringify([{ status: "ahead", ahead_by: 1, files: [{ filename: "README.md" }] }]));
      }
      return originalRunner(executable, args);
    };
    const updatedDependencies = { ...testCase.dependencies, commandRunner: runner, snapshot: async () => worktreeSnapshot("feature/api-update", [{ path: "/repo", branch: "feature/api-update", open_workspace_id: "w1" }]) };
    currentPr = makePullRequest({ headRefName: "middle/api-update", headRefOid: middleHead });
    commentHead = middleHead;
    await reconcile(testCase.environment, updatedDependencies);
    currentPr = makePullRequest({ headRefName: "returned/api-update", headRefOid: returnedHead });
    commentHead = returnedHead;
    await reconcile(testCase.environment, updatedDependencies);
    currentPr = testCase.pr;
    commentHead = HEAD_SHA;
    await reconcile(testCase.environment, updatedDependencies);
    const runs = testCase.calls.filter(({ executable, args }) => executable === "herdr-test" && args[0] === "pane" && args[1] === "run");
    expect(runs).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(testCase.stateDirectory, "notified.json"), "utf8")).dispatched).toEqual([
      `${REPOSITORY}#98:${HEAD_SHA}:needs-fix`,
    ]);
  });
});

describe("watch lifecycle", () => {
  test("reconciles while the plugin is enabled and exits when it is disabled", async () => {
    const testCase = harness();
    let enabledChecks = 0;
    let pauses = 0;
    await watch(testCase.environment, {
      ...testCase.dependencies,
      pluginEnabled: () => ++enabledChecks <= 2,
      waitForEvent: async (milliseconds) => { pauses += 1; expect(milliseconds).toBe(15_000); return null; },
    });
    expect(pauses).toBe(1);
    expect(testCase.calls.some(({ executable, args }) => executable === "gh" && args[0] === "pr" && args[1] === "list")).toBe(true);
  });

  test("exits when Herdr shuts down instead of leaving a watcher behind", async () => {
    const testCase = harness();
    const loggerMessages: string[] = [];
    let enabledChecks = 0;
    const commandRunner: CommandRunner = (executable, args) => executable === "herdr-test" && args[0] === "api" && args[1] === "snapshot"
      ? result("Herdr session is unavailable", 1)
      : (testCase.dependencies.commandRunner as CommandRunner)(executable, args);
    await watch(testCase.environment, {
      ...testCase.dependencies,
      commandRunner,
      pluginEnabled: () => ++enabledChecks <= 2,
      snapshot: async () => { throw new Error("Herdr session is unavailable"); },
      waitForEvent: async () => { throw new Error("event stream closed"); },
      logger: (message) => loggerMessages.push(message),
    });
    expect(loggerMessages).toContain("Herdr watcher reconnecting after error: Herdr session is unavailable");
    expect(loggerMessages).toContain("Herdr session is unavailable; restart Herdr, then verify the watcher plugin is enabled with `herdr plugin list`.");
  });

  test("does not poll or notify when launched outside Herdr", async () => {
    const testCase = harness();
    delete testCase.environment.HERDR_ENV;
    await expect(watch(testCase.environment, testCase.dependencies)).rejects.toThrow("active Herdr plugin context");
    expect(testCase.calls).toHaveLength(0);
  });
});
