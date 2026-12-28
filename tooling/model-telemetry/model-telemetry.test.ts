import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { validatePrBody } from "../../scripts/check-pr-body";
import {
  attributableAllowanceObservations,
  allowlistedSessionFields,
  buildTaskLifecycle,
  identityObservation,
  joinReviewSessions,
  median,
  normalizeGitHubRemote,
  parseCorrectivePullRequestReferences,
  parseReviewerLine,
  reviewEvents,
  summarizeReviewsByReviewer,
  summarizeSession,
  unsuccessfulSessionSummary,
  validateAllowanceObservation,
  type AllowanceObservation,
  type AttemptRecord,
  type ReviewEvent,
} from "./lib";
import { summarizeCodexLog } from "./codex";

const telemetryCli = join(import.meta.dir, "model-telemetry.ts");

describe("normalizeGitHubRemote", () => {
  test("normalizes SSH and HTTPS GitHub origins", () => {
    expect(normalizeGitHubRemote("git@github.com:sample-owner/thread-atlas.git")).toBe("sample-owner/thread-atlas");
    expect(normalizeGitHubRemote("https://github.com/sample-owner/thread-atlas.git")).toBe("sample-owner/thread-atlas");
    expect(normalizeGitHubRemote("ssh://git@github.com/sample-owner/thread-atlas")).toBe("sample-owner/thread-atlas");
    expect(normalizeGitHubRemote("https://gitlab.com/sample-owner/thread-atlas.git")).toBeNull();
  });
});

describe("session identity and metrics", () => {
  test("represents missing reasoning effort and observed model as unknown", () => {
    const metrics = summarizeSession({ messages: [{ role: "assistant" }] }, "configured-model");
    expect(metrics.configuredModel).toBe("configured-model");
    expect(metrics.observedModel).toEqual({ status: "unknown" });
    expect(metrics.observedReasoningEffort).toEqual({ status: "unknown" });
  });

  test("represents multiple observed models as mixed and keeps configured identity separate", () => {
    const metrics = summarizeSession({
      messages: [
        { role: "assistant", model: "model-a", provider: "provider-a", reasoning_effort: "low" },
        { role: "assistant", model: "model-b", provider: "provider-b", reasoning_effort: "high" },
      ],
    }, "configured-model");
    expect(metrics.configuredModel).toBe("configured-model");
    expect(metrics.observedModel).toEqual({ status: "mixed", values: ["model-a", "model-b"] });
    expect(metrics.observedProvider).toEqual({ status: "mixed", values: ["provider-a", "provider-b"] });
    expect(metrics.observedReasoningEffort).toEqual({ status: "mixed", values: ["high", "low"] });
  });

  test("preserves cost and context snapshots as separate measures", () => {
    const metrics = summarizeSession({
      meta: { prompt_tokens: 1200, completion_tokens: 50, total_tokens: 1300, cost: 0.42 },
      messages: [
        { role: "user", created: "2026-10-01T10:00:00Z" },
        { role: "assistant", created: "2026-10-01T10:00:05Z", model: "model-a", parts: [{ type: "tool_call", name: "view" }] },
        { role: "assistant", created: "2026-10-01T10:02:05Z", model: "model-a", parts: [{ type: "tool_call", name: "agent" }] },
      ],
    });
    expect(metrics).toMatchObject({
      observedModel: { status: "known", value: "model-a" },
      assistantMessages: 2,
      toolCalls: 2,
      subagentCalls: 1,
      firstAt: "2026-10-01T10:00:00.000Z",
      lastAt: "2026-10-01T10:02:05.000Z",
      wallSeconds: 125,
      contextPromptTokens: 1200,
      lastStepCompletionTokens: 50,
      contextTotalTokens: 1300,
      recordedCost: 0.42,
    });
    expect(metrics).not.toHaveProperty("tokenSpend");
  });

  test("identity observations are normalized to explicit unknown, known, or mixed states", () => {
    expect(identityObservation([])).toEqual({ status: "unknown" });
    expect(identityObservation(["one", "one"])).toEqual({ status: "known", value: "one" });
    expect(identityObservation(["two", "one"])).toEqual({ status: "mixed", values: ["one", "two"] });
  });

  test("persists only explicitly allowlisted saved-session metadata", () => {
    const metrics = allowlistedSessionFields({
      meta: { cost: 0.2, success: true },
      messages: [{ role: "assistant", model: "model-a", text: "assistant-secret", parts: [{ type: "tool_call", payload: "tool-secret" }] } as never],
      reviewText: "review-secret",
    } as never, "configured-model");
    const persisted = JSON.stringify(metrics);
    for (const secret of ["assistant-secret", "tool-secret", "review-secret"]) expect(persisted).not.toContain(secret);
    expect(persisted).toContain("model-a");
  });
});

const gateBody = [
  "## review-gate: needs-fix",
  "head-sha: 1111111111111111111111111111111111111111",
  "review-round: 0",
  "reviewed-files: 2",
  "blocking-set: src/a.ts",
  "next-action: from-pr-review https://github.com/sample-owner/example/pull/12",
].join("\n");

describe("reviewEvents", () => {
  test("parses trusted gates and excludes a structurally valid gate from an untrusted reviewer", () => {
    const trustedBody = gateBody;
    const untrustedBody = [
      "## review-gate: merge-candidate",
      "head-sha: 1111111111111111111111111111111111111111",
      "review-round: 0",
      "reviewed-files: 2",
      "blocking-set: ",
      "next-action: gh pr merge 12 --squash --match-head-commit 1111111111111111111111111111111111111111",
    ].join("\n");
    const untrustedEvents = reviewEvents("sample-owner/example", 12, [
      { author: { login: "random-user" }, createdAt: "2026-10-01T10:06:00Z", body: untrustedBody },
    ], new Set(["review-bot"]));
    const events = reviewEvents("sample-owner/example", 12, [
      { author: { login: "review-bot" }, createdAt: "2026-10-01T10:05:00Z", body: trustedBody },
    ], new Set(["review-bot"]));
    expect(untrustedEvents).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0].commentedAt).toBe("2026-10-01T10:05:00Z");
    expect(events[0]).toMatchObject({
      repo: "sample-owner/example",
      prNumber: 12,
      verdict: "needs-fix",
      headSha: "1111111111111111111111111111111111111111",
      reviewRound: 0,
      reviewedFiles: 2,
      blockingSet: ["src/a.ts"],
    });
  });
});

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    version: 1,
    sessionId: "s",
    cwd: "/tmp/repo",
    projectDir: "/tmp/repo",
    configuredModel: "configured-a",
    firstSeenAt: "2026-10-01T10:00:00Z",
    repo: "sample-owner/example",
    branch: "issue-12",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    capturedAt: "2026-10-01T10:03:00Z",
    prNumber: 12,
    issueNumbers: [12],
    reopenedIssueNumbers: [],
    correctivePullRequestNumbers: [],
    issueStates: { "12": "OPEN" },
    prState: "OPEN",
    prMergedAt: null,
    harness: "crush",
    harnessVersion: null,
    parentSessionId: null,
    activeSeconds: null,
    toolErrors: 0,
    compactionCount: 0,
    operatorMessages: null,
    cumulativeInputTokens: null,
    cumulativeOutputTokens: null,
    cumulativeReasoningTokens: null,
    cumulativeCacheReadTokens: null,
    cumulativeCacheWriteTokens: null,
    observedModel: { status: "known", value: "model-a" },
    observedProvider: { status: "known", value: "provider-a" },
    observedReasoningEffort: { status: "unknown" },
    assistantMessages: 1,
    toolCalls: 4,
    subagentCalls: 0,
    firstAt: "2026-10-01T10:00:00Z",
    lastAt: "2026-10-01T10:02:00Z",
    wallSeconds: 120,
    contextPromptTokens: 1000,
    lastStepCompletionTokens: 100,
    contextTotalTokens: 1100,
    recordedCost: 0.1,
    successful: true,
    skills: ["from-issue"],
    ...overrides,
  };
}

function review(overrides: Partial<ReviewEvent> = {}): ReviewEvent {
  return {
    repo: "sample-owner/example",
    prNumber: 12,
    verdict: "needs-fix",
    headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    reviewRound: 0,
    reviewedFiles: 2,
    blockingSet: ["src/a.ts"],
    blockingFindingCount: 0,
    blockingFindingsComplete: false,
    rebaseline: false,
    commentedAt: "2026-10-01T10:05:00Z",
    reviewer: { provider: "unknown", model: "unknown", effort: "unknown", surface: "unknown" },
    ...overrides,
  };
}

describe("buildTaskLifecycle", () => {
  test("counts unsuccessful sessions without a linked PR in the overall outcome", () => {
    const attempts = [
      attempt({ successful: false }),
      attempt({ sessionId: "unlinked", repo: "sample-owner/example", prNumber: null, successful: false }),
    ];
    expect(unsuccessfulSessionSummary(attempts)).toEqual({ total: 2, unlinked: 1 });
  });

  test("reports uncertain transitions for unknown and mixed observed identities", () => {
    for (const observedModel of [{ status: "unknown" as const }, { status: "mixed" as const, values: ["model-a", "model-b"] }]) {
      const lifecycle = buildTaskLifecycle([
        attempt(),
        attempt({
          sessionId: observedModel.status,
          firstAt: "2026-10-01T10:10:00Z",
          lastAt: "2026-10-01T10:12:00Z",
          observedModel,
        }),
      ], [review()])[0];
      expect(lifecycle.attempts[1].phase).toBe("uncertain");
    }
    const afterUnknown = buildTaskLifecycle([
      attempt({ observedModel: { status: "unknown" } }),
      attempt({ sessionId: "known-after-unknown", firstAt: "2026-10-01T10:10:00Z", observedModel: { status: "known", value: "model-b" } }),
    ], [review()])[0];
    expect(afterUnknown.attempts[1].phase).toBe("uncertain");
    const unknownImmediatelyBefore = buildTaskLifecycle([
      attempt(),
      attempt({ sessionId: "unknown-between", firstAt: "2026-10-01T10:10:00Z", observedModel: { status: "unknown" } }),
      attempt({ sessionId: "known-after-unknown", firstAt: "2026-10-01T10:20:00Z", observedModel: { status: "known", value: "model-a" } }),
    ], [review()])[0];
    expect(unknownImmediatelyBefore.attempts[2].phase).toBe("uncertain");
  });

  test("keeps gate acceptance separate from actual merge state and reports outcomes", () => {
    const lifecycle = buildTaskLifecycle([
      attempt(),
      attempt({
        sessionId: "repair",
        firstSeenAt: "2026-10-01T10:10:00Z",
        firstAt: "2026-10-01T10:10:00Z",
        lastAt: "2026-10-01T10:12:00Z",
        successful: false,
        reopenedIssueNumbers: [12],
        correctivePullRequestNumbers: ["sample-owner/example#14"],
        recordedCost: 0.2,
      }),
      attempt({
        sessionId: "escalation",
        configuredModel: "configured-b",
        observedModel: { status: "known", value: "model-b" },
        firstSeenAt: "2026-10-01T10:20:00Z",
        firstAt: "2026-10-01T10:20:00Z",
        lastAt: "2026-10-01T10:22:00Z",
        recordedCost: 0.3,
      }),
    ], [
      review({ verdict: "needs-fix" }),
      review({ verdict: "needs-fix", commentedAt: "2026-10-01T10:15:00Z", reviewRound: 1 }),
      review({ verdict: "merge-candidate", blockingSet: [], commentedAt: "2026-10-01T10:25:00Z", reviewRound: 2 }),
    ])[0];
    expect(lifecycle.gateAccepted).toBe(true);
    expect(lifecycle.merged).toBe(false);
    expect(lifecycle.prState).toBe("OPEN");
    expect(lifecycle.unsuccessfulSessions).toBe(1);
    expect(lifecycle.repairAttempts).toBe(1);
    expect(lifecycle.escalated).toBe(true);
    expect(lifecycle.reopenedIssueNumbers).toEqual([12]);
    expect(lifecycle.correctivePullRequestNumbers).toEqual(["sample-owner/example#14"]);
    expect(lifecycle.totalRecordedCost).toBeCloseTo(0.6);
    expect(lifecycle.finalContextTokens).toBe(1100);
    expect(lifecycle.totalRecordedCost).not.toBe(lifecycle.finalContextTokens);
  });

  test("excludes child sessions from repair/escalation transitions and review joins", () => {
    const lifecycle = buildTaskLifecycle([
      attempt({ sessionId: "initial", firstAt: "2026-10-01T10:00:00Z", lastAt: "2026-10-01T10:02:00Z" }),
      attempt({
        sessionId: "repair",
        firstAt: "2026-10-01T10:10:00Z",
        lastAt: "2026-10-01T10:12:00Z",
        observedModel: { status: "known", value: "model-a" },
      }),
      attempt({
        sessionId: "same-model-child",
        parentSessionId: "repair",
        firstAt: "2026-10-01T10:13:00Z",
        lastAt: "2026-10-01T10:14:00Z",
        observedModel: { status: "known", value: "model-a" },
      }),
      attempt({
        sessionId: "different-model-child",
        parentSessionId: "repair",
        firstAt: "2026-10-01T10:15:00Z",
        lastAt: "2026-10-01T10:16:00Z",
        observedModel: { status: "known", value: "model-b" },
      }),
    ], [
      review({ verdict: "needs-fix", commentedAt: "2026-10-01T10:05:00Z" }),
      review({ verdict: "merge-candidate", blockingSet: [], commentedAt: "2026-10-01T10:20:00Z", reviewRound: 1 }),
    ])[0];
    expect(lifecycle.gateAccepted).toBe(true);
    expect(lifecycle.repairAttempts).toBe(1);
    expect(lifecycle.escalated).toBe(false);
    const byId = new Map(lifecycle.attempts.map((entry) => [entry.sessionId, entry]));
    expect(byId.get("initial")?.phase).toBe("initial");
    expect(byId.get("repair")?.phase).toBe("repair");
    expect(byId.get("same-model-child")?.phase).toBe("continuation");
    expect(byId.get("different-model-child")?.phase).toBe("continuation");
    expect(byId.get("repair")?.review?.reviewRound).toBe(1);
    expect(byId.get("same-model-child")?.review).toBeNull();
    expect(byId.get("different-model-child")?.review).toBeNull();
  });

  test("reports merged PRs independently of gate verdicts", () => {
    const lifecycle = buildTaskLifecycle([
      attempt({ prState: "MERGED", prMergedAt: "2026-10-01T11:00:00Z" }),
    ], [])[0];
    expect(lifecycle.gateAccepted).toBe(false);
    expect(lifecycle.merged).toBe(true);
    expect(lifecycle.prMergedAt).toBe("2026-10-01T11:00:00Z");
  });

  test("keeps same-file later PRs unlinked unless explicitly identified as corrective", () => {
    expect(parseCorrectivePullRequestReferences("Updated the same paths in pull/99.", "sample-owner/example")).toEqual([]);
    expect(parseCorrectivePullRequestReferences("Corrective-PR: #19\nCorrective-PR: https://github.com/sample-owner/example/pull/20\nCorrective-PR: https://github.com/foreign-owner/example/pull/20", "sample-owner/example")).toEqual([
      "sample-owner/example#19",
      "sample-owner/example#20",
    ]);
  });

  test("keeps repository identity on explicitly linked corrective PRs", () => {
    expect(parseCorrectivePullRequestReferences("Updated the same paths in pull/99.", "sample-owner/example")).toEqual([]);
    expect(parseCorrectivePullRequestReferences("Corrective-PR: #19\nCorrective-PR: https://github.com/sample-owner/example/pull/20\nCorrective-PR: https://github.com/foreign-owner/example/pull/20", "sample-owner/example")).toEqual([
      "sample-owner/example#19",
      "sample-owner/example#20",
    ]);
    expect(buildTaskLifecycle([
      attempt({ correctivePullRequestNumbers: ["sample-owner/example#14"] }),
      attempt({ sessionId: "another", correctivePullRequestNumbers: ["another-owner/example#14"] }),
    ], [])[0].correctivePullRequestNumbers).toEqual(["another-owner/example#14", "sample-owner/example#14"]);
    expect(parseCorrectivePullRequestReferences("Corrective-PR: #20", "another-owner/example")).toEqual([
      "another-owner/example#20",
    ]);
    const lifecycle = buildTaskLifecycle([
      attempt({ sessionId: "local-a", correctivePullRequestNumbers: ["sample-owner/example#14"] }),
      attempt({ sessionId: "local-b", correctivePullRequestNumbers: ["sample-owner/example#14"] }),
    ], [])[0];
    expect(lifecycle.correctivePullRequestNumbers).toEqual(["sample-owner/example#14"]);
    expect(buildTaskLifecycle([
      attempt({ sessionId: "foreign", correctivePullRequestNumbers: ["another-owner/example#14"] }),
    ], [])[0].correctivePullRequestNumbers).toEqual(["another-owner/example#14"]);
    expect(buildTaskLifecycle([
      attempt({ repo: "sample-owner/example", correctivePullRequestNumbers: ["sample-owner/example#14"] }),
      attempt({ repo: "another-owner/example", correctivePullRequestNumbers: ["another-owner/example#14"] }),
    ], []).map((task) => task.correctivePullRequestNumbers)).toEqual([
      ["another-owner/example#14"],
      ["sample-owner/example#14"],
    ]);
  });
});

const allowance: AllowanceObservation = {
  version: 1,
  observedAt: "2026-10-01T12:00:00Z",
  value: 75,
  unit: "percent",
  periodStart: "2026-10-01T00:00:00Z",
  periodEnd: "2026-11-01T00:00:00Z",
  resetBoundaryAt: "2026-11-01T00:00:00Z",
  batchId: "batch-1",
  contaminated: true,
  attribution: "unattributable",
};

describe("allowance observations", () => {
  test("requires period, reset boundary and batch while retaining unattributable contamination", () => {
    expect(validateAllowanceObservation(allowance)).toEqual(allowance);
    expect(validateAllowanceObservation(allowance).attribution).toBe("unattributable");
    expect(validateAllowanceObservation(allowance).contaminated).toBe(true);
    expect(attributableAllowanceObservations([allowance])).toEqual([]);
    expect(() => validateAllowanceObservation({ ...allowance, batchId: "" })).toThrow();
  });
});

describe("persistence", () => {
  test("sync produces stable metadata-only ledgers on repeat runs", () => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-test-"));
    const repository = mkdtempSync(join(tmpdir(), "model-telemetry-repo-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const previousPath = process.env.PATH;
    const previousRoot = process.env.TRACER_MODEL_TELEMETRY_ROOT;
    const previousReviewers = process.env.TRACER_REVIEWER_LOGINS;
    try {
      execFileSync("git", ["init", "--quiet", repository]);
      execFileSync("git", ["-C", repository, "remote", "add", "origin", "https://github.com/example/repo.git"]);
      const ghPath = join(bin, "gh");
      const crushPath = join(bin, "crush");
      const persistedVerdict = [
        "## review-gate: needs-fix",
        "head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "review-round: 0",
        "reviewed-files: 1",
        "blocking-set: src/a.ts",
        "next-action: from-pr-review https://github.com/example/repo/pull/12",
        "",
        "### Spec",
        "- [medium] [fix-now] `src/a.ts` (review finding) — Persisted prose sentinel-redaction-token.",
      ].join("\n");
      const persistedPullRequest = [{
        number: 12,
        state: "OPEN",
        mergedAt: null,
        headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headRefName: "main",
        body: "Corrective-PR: #14",
        closingIssuesReferences: [],
        comments: [
          { author: { login: "reviewer" }, body: persistedVerdict, createdAt: "2026-10-01T10:05:00Z" },
          { author: { login: "reviewer" }, body: "review-secret", createdAt: "2026-10-01T10:06:00Z" },
        ],
      }];
      writeFileSync(ghPath, `#!/bin/sh
case "$*" in
  *"actions/variables?per_page=100 --paginate --slurp"*) printf '%s\\n' '[{"total_count":1,"variables":[{"name":"TRACER_REVIEWER_LOGINS","value":"reviewer"}]}]' ;;
  *) printf '%s\\n' '${JSON.stringify(persistedPullRequest)}' ;;
esac
`);
      writeFileSync(crushPath, `#!/bin/sh\nprintf '%s\\n' '{"meta":{"cost":0.2},"messages":[{"role":"user","text":"assistant-secret"},{"role":"assistant","model":"model-a","created":"2026-10-01T10:00:00Z","parts":[{"type":"tool_call","name":"bash","payload":"tool-secret"}]}]}'\n`);
      chmodSync(ghPath, 0o755);
      chmodSync(crushPath, 0o755);
      const home = join(root, "home");
      mkdirSync(home);
      const environment = {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${previousPath ?? ""}`,
        TRACER_MODEL_TELEMETRY_ROOT: root,
        TRACER_REVIEWER_LOGINS: "reviewer",
        CRUSH_SESSION_ID: "session-1",
        CRUSH_CWD: repository,
      };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: environment });
      execFileSync("bun", [telemetryCli, "allowance", "add", "--observed-at", "2026-10-01T12:00:00Z", "--value", "75", "--unit", "percent", "--period-start", "2026-10-01T00:00:00Z", "--period-end", "2026-11-01T00:00:00Z", "--reset-boundary", "2026-11-01T00:00:00Z", "--batch", "batch-1", "--contaminated"], { cwd: repository, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const firstAttempts = readFileSync(join(root, "attempts.jsonl"), "utf8");
      const firstReviews = readFileSync(join(root, "reviews.jsonl"), "utf8");
      const firstAllowance = readFileSync(join(root, "allowance-observations.jsonl"), "utf8");
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readFileSync(join(root, "attempts.jsonl"), "utf8")).toBe(firstAttempts);
      expect(readFileSync(join(root, "reviews.jsonl"), "utf8")).toBe(firstReviews);
      expect(readFileSync(join(root, "allowance-observations.jsonl"), "utf8")).toBe(firstAllowance);
      const attemptRecords = firstAttempts.trim().split("\n").map((line) => JSON.parse(line));
      const reviewRecords = firstReviews.trim().split("\n").map((line) => JSON.parse(line));
      expect(attemptRecords).toHaveLength(1);
      expect(attemptRecords[0]).toMatchObject({ repo: "example/repo", prNumber: 12, correctivePullRequestNumbers: ["example/repo#14"] });
      expect(reviewRecords).toHaveLength(1);
      expect(reviewRecords[0]).toMatchObject({ repo: "example/repo", prNumber: 12, verdict: "needs-fix", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", reviewRound: 0, reviewedFiles: 1, blockingSet: ["src/a.ts"], blockingFindingCount: 1 });
      expect(reviewRecords[0].blockingFindingsComplete).toBe(true);
      for (const name of ["attempts.jsonl", "reviews.jsonl", "sessions/session-1.json"]) {
        const persisted = readFileSync(join(root, name), "utf8");
        for (const secret of ["assistant-secret", "tool-secret", "review-secret", "sentinel-redaction-token"]) expect(persisted).not.toContain(secret);
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousRoot === undefined) delete process.env.TRACER_MODEL_TELEMETRY_ROOT;
      else process.env.TRACER_MODEL_TELEMETRY_ROOT = previousRoot;
      if (previousReviewers === undefined) delete process.env.TRACER_REVIEWER_LOGINS;
      else process.env.TRACER_REVIEWER_LOGINS = previousReviewers;
      rmSync(root, { recursive: true, force: true });
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("sync selects patched Crush when executable and falls back otherwise", () => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-binary-test-"));
    const previousPath = process.env.PATH;
    const scenarios = [
      { name: "patched", patched: "executable", selected: "patched" },
      { name: "missing", patched: "missing", selected: "path" },
      { name: "non-executable", patched: "non-executable", selected: "path" },
      { name: "dangling-current", patched: "dangling-current", selected: "path" },
    ] as const;
    const makeStub = (model: string, callLog: string) => `#!/bin/sh\nprintf '%s\\n' "$*" > '${callLog}.args'\nprintf '%s\\n' "$PWD" > '${callLog}.cwd'\nprintf '%s\\n' '{"messages":[{"role":"assistant","model":"${model}"}]}'\n`;
    try {
      for (const scenario of scenarios) {
        const scenarioRoot = join(root, scenario.name);
        const home = join(scenarioRoot, "home");
        const bin = join(scenarioRoot, "bin");
        const repository = resolve(scenarioRoot, "repository");
        mkdirSync(home, { recursive: true });
        mkdirSync(bin);
        mkdirSync(repository);
        execFileSync("git", ["init", "--quiet", repository]);
        const patchedRoot = join(home, ".local/share/crush-patched");
        mkdirSync(patchedRoot, { recursive: true });
        const current = join(patchedRoot, "current");
        const patchedPath = join(current, "crush");
        if (scenario.patched === "dangling-current") {
          symlinkSync(join(patchedRoot, "missing-current"), current);
        } else if (scenario.patched !== "missing") {
          mkdirSync(current);
          writeFileSync(patchedPath, makeStub("patched-model", join(scenarioRoot, "patched-call")));
          chmodSync(patchedPath, scenario.patched === "executable" ? 0o755 : 0o644);
        }
        const pathCrush = join(bin, "crush");
        writeFileSync(pathCrush, makeStub("path-model", join(scenarioRoot, "path-call")));
        chmodSync(pathCrush, 0o755);
        const environment = {
          ...process.env,
          HOME: home,
          PATH: `${bin}:${previousPath ?? ""}`,
          TRACER_MODEL_TELEMETRY_ROOT: join(scenarioRoot, "telemetry"),
          TRACER_REVIEWER_LOGINS: "",
          CRUSH_SESSION_ID: "session-1",
          CRUSH_CWD: repository,
        };
        execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: environment });
        execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
        const attempts = readFileSync(join(scenarioRoot, "telemetry", "attempts.jsonl"), "utf8");
        const [attempt] = attempts.trim().split("\n").map((line) => JSON.parse(line));
        expect(attempt.observedModel).toEqual({ status: "known", value: `${scenario.selected}-model` });
        const selectedCall = join(scenarioRoot, `${scenario.selected}-call`);
        const unusedCall = join(scenarioRoot, `${scenario.selected === "patched" ? "path" : "patched"}-call`);
        expect(readFileSync(`${selectedCall}.args`, "utf8").trim()).toBe("session show session-1 --json");
        expect(readFileSync(`${selectedCall}.cwd`, "utf8").trim()).toBe(realpathSync(repository));
        expect(existsSync(`${unusedCall}.args`)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sync resolves trusted reviewer logins once per repository and keeps each repository isolated", () => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-repo-policy-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const firstRepository = join(root, "first-repository");
    const firstSecondRepository = join(root, "first-second-repository");
    const secondRepository = join(root, "second-repository");
    const telemetryRoot = join(root, "telemetry");
    const lookupLog = join(root, "policy-lookups.log");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      initPolicyRepo(firstRepository, "sample-owner/example", "feature-one");
      initPolicyRepo(firstSecondRepository, "sample-owner/example", "feature-two");
      initPolicyRepo(secondRepository, "unrelated-owner/foreign", "feature-three");
      const firstHead = execFileSync("git", ["-C", firstRepository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const firstSecondHead = execFileSync("git", ["-C", firstSecondRepository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const secondHead = execFileSync("git", ["-C", secondRepository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const pullRequest = (headSha: string, number: number, branch: string) => samplePullRequest({
        number,
        headRefOid: headSha,
        headRefName: branch,
        comments: [{ author: { login: "reviewer" }, createdAt: "2026-11-01T10:05:00Z", body: verdictBody({ headSha, round: 0 }).replace("/pull/12", `/pull/${number}`) }],
      });
      writePolicyGhStub(bin, {
        "sample-owner/example": { policy: "reviewer", pullRequests: [pullRequest(firstHead, 12, "feature-one"), pullRequest(firstSecondHead, 13, "feature-two")] },
        "unrelated-owner/foreign": { policy: "other", pullRequests: [pullRequest(secondHead, 14, "feature-three")] },
      }, lookupLog, {
        pullRequests: [
          pullRequest(firstHead, 12, "feature-one"),
          pullRequest(firstSecondHead, 13, "feature-two"),
          pullRequest(secondHead, 14, "feature-three"),
        ],
      });
      writeCrushStub(bin, {
        "policy-session-first": { messages: [{ role: "assistant", model: "model-a", created: "2026-11-01T10:00:00Z" }] },
        "policy-session-first-two": { messages: [{ role: "assistant", model: "model-c", created: "2026-11-01T10:01:00Z" }] },
        "policy-session-second": { messages: [{ role: "assistant", model: "model-b", created: "2026-11-01T10:02:00Z" }] },
      });
      const environment = {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        TRACER_MODEL_TELEMETRY_ROOT: telemetryRoot,
        TRACER_REVIEWER_LOGINS: "reviewer",
      };
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-first", "--cwd", firstRepository], { cwd: firstRepository, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-first-two", "--cwd", firstSecondRepository], { cwd: firstSecondRepository, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-second", "--cwd", secondRepository], { cwd: secondRepository, env: environment });
      const firstSync = spawnSync("bun", [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(firstSync.status).toBe(0);
      const firstReviews = readJsonlRecords(join(telemetryRoot, "reviews.jsonl"));
      expect(readAttemptRecords(telemetryRoot).map(({ repo, branch, headSha, prNumber }) => [repo, branch, headSha, prNumber])).toEqual([
        ["sample-owner/example", "feature-one", firstHead, 12],
        ["sample-owner/example", "feature-two", firstSecondHead, 13],
        ["unrelated-owner/foreign", "feature-three", secondHead, 14],
      ]);
      expect(firstReviews.map(({ repo, prNumber, headSha }) => [repo, prNumber, headSha]).sort()).toEqual([
        ["sample-owner/example", 12, firstHead],
        ["sample-owner/example", 13, firstSecondHead],
      ].sort());
      expect(readAttemptRecords(telemetryRoot)).toHaveLength(3);
      expect(existsSync(lookupLog) ? readFileSync(lookupLog, "utf8").trim().split("\n").sort() : []).toEqual([
        "sample-owner/example",
        "unrelated-owner/foreign",
      ]);
      const firstReviewLedger = readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8");
      const secondSync = spawnSync("bun", [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(secondSync.status).toBe(0);
      expect(readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8")).toBe(firstReviewLedger);
      expect(readFileSync(lookupLog, "utf8").trim().split("\n").sort()).toEqual([
        "sample-owner/example",
        "sample-owner/example",
        "unrelated-owner/foreign",
        "unrelated-owner/foreign",
      ]);
      const emptyPolicySync = spawnSync("bun", [telemetryCli, "sync"], {
        cwd: root,
        encoding: "utf8",
        env: { ...environment, TRACER_REVIEWER_LOGINS: "" },
      });
      expect(emptyPolicySync.status).toBe(0);
      expect(emptyPolicySync.stderr).toContain("preserving prior review telemetry and syncing attempts only");
      expect(readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8")).toBe(firstReviewLedger);
      expect(readAttemptRecords(telemetryRoot)).toHaveLength(3);
      expect(readFileSync(lookupLog, "utf8").trim().split("\n").sort()).toEqual([
        "sample-owner/example",
        "sample-owner/example",
        "unrelated-owner/foreign",
        "unrelated-owner/foreign",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["denied", "ambiguous", "incomplete"] as const)("sync keeps prior reviews on %s lookup and trusts ptstory only for confirmed absence", (failure) => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-policy-errors-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const malformedRepository = join(root, "malformed-repository");
    const failedRepository = join(root, "failed-repository");
    const emptyRepository = join(root, "empty-repository");
    const missingRepository = join(root, "missing-repository");
    const telemetryRoot = join(root, "telemetry");
    const lookupLog = join(root, "policy-lookups.log");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(telemetryRoot);
      initPolicyRepo(malformedRepository, "sample-owner/example", "issue-malformed");
      initPolicyRepo(failedRepository, "unrelated-owner/foreign", "issue-failed");
      initPolicyRepo(emptyRepository, "empty-owner/empty", "issue-empty");
      initPolicyRepo(missingRepository, "fallback-owner/fallback", "issue-missing");
      const headFor = (repository: string) => execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const pullRequest = (headSha: string, login: string, headRefName: string) => samplePullRequest({
        headRefOid: headSha,
        headRefName,
        comments: [{ author: { login }, createdAt: "2026-11-01T10:05:00Z", body: verdictBody({ headSha, round: 0 }) }],
      });
      writePolicyGhStub(bin, {
        "sample-owner/example": { policy: "malformed", pullRequests: [pullRequest(headFor(malformedRepository), "reviewer", "issue-malformed")] },
        "unrelated-owner/foreign": { policy: failure, pullRequests: [pullRequest(headFor(failedRepository), "ptstory", "issue-failed")] },
        "empty-owner/empty": { policy: "empty", pullRequests: [pullRequest(headFor(emptyRepository), "reviewer", "issue-empty")] },
        "fallback-owner/fallback": { policy: "missing", pullRequests: [pullRequest(headFor(missingRepository), "ptstory", "issue-missing")] },
      }, lookupLog);
      writeCrushStub(bin, {
        "policy-session-malformed": { messages: [{ role: "assistant", model: "model-a", created: "2026-11-01T10:00:00Z", text: "private-prompt-sentinel" }] },
        "policy-session-failed": { messages: [{ role: "assistant", model: "model-b", created: "2026-11-01T10:01:00Z" }] },
        "policy-session-empty": { messages: [{ role: "assistant", model: "model-d", created: "2026-11-01T10:02:00Z" }] },
        "policy-session-missing": { messages: [{ role: "assistant", model: "model-c", created: "2026-11-01T10:03:00Z" }] },
      });
      const { reviewer: _reviewer, ...legacyReview } = review({ repo: "unrelated-owner/foreign", headSha: "d".repeat(40), commentedAt: "2026-10-01T10:06:00Z" });
      const priorReviews = [
        review({ repo: "sample-owner/example", headSha: "c".repeat(40), commentedAt: "2026-10-01T10:05:00Z" }),
        legacyReview,
        review({ repo: "empty-owner/empty", headSha: "e".repeat(40), commentedAt: "2026-10-01T10:07:00Z" }),
      ];
      writeFileSync(join(telemetryRoot, "reviews.jsonl"), priorReviews.map((row) => JSON.stringify(row)).join("\n") + "\n");
      const environment = {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        TRACER_MODEL_TELEMETRY_ROOT: telemetryRoot,
        TRACER_OPENCODE_STORE: join(root, "missing.db"),
        TRACER_REVIEWER_LOGINS: "reviewer",
      };
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-malformed", "--cwd", malformedRepository], { cwd: malformedRepository, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-failed", "--cwd", failedRepository], { cwd: failedRepository, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-empty", "--cwd", emptyRepository], { cwd: emptyRepository, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--session", "policy-session-missing", "--cwd", missingRepository], { cwd: missingRepository, env: environment });
      const result = spawnSync("bun", [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(result.status).toBe(0);
      const failureReason = failure === "incomplete" ? "malformed" : "lookup";
      expect(result.stderr.trim().split("\n").sort()).toEqual([
        "warning: could not resolve TRACER_REVIEWER_LOGINS for empty-owner/empty (empty); preserving prior review telemetry for that repository",
        "warning: could not resolve TRACER_REVIEWER_LOGINS for sample-owner/example (malformed); preserving prior review telemetry for that repository",
        `warning: could not resolve TRACER_REVIEWER_LOGINS for unrelated-owner/foreign (${failureReason}); preserving prior review telemetry for that repository`,
      ]);
      const syncedReviews = readJsonlRecords(join(telemetryRoot, "reviews.jsonl"));
      expect(syncedReviews.slice(0, 3)).toEqual(priorReviews);
      expect(syncedReviews.slice(3)).toMatchObject([{
        repo: "fallback-owner/fallback",
        headSha: headFor(missingRepository),
        reviewer: { provider: "unknown", model: "unknown", effort: "unknown", surface: "unknown" },
        commentedAt: "2026-11-01T10:05:00Z",
      }]);
      expect(readAttemptRecords(telemetryRoot)).toHaveLength(4);
      expect(existsSync(lookupLog) ? readFileSync(lookupLog, "utf8").trim().split("\n").sort() : []).toEqual([
        "empty-owner/empty",
        "fallback-owner/fallback",
        "sample-owner/example",
        "unrelated-owner/foreign",
      ]);
      const paths = ["attempts.jsonl", "reviews.jsonl", "review-sessions.jsonl"].map((name) => join(telemetryRoot, name));
      const ledgers = paths.map((path) => readFileSync(path, "utf8"));
      for (const ledger of ledgers) {
        expect(ledger).not.toContain("private-prompt-sentinel");
        expect(ledger).not.toContain("fake-token-value");
      }
      const repeated = spawnSync("bun", [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(repeated.status).toBe(0);
      expect(repeated.stderr).toBe(result.stderr);
      expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(ledgers);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mark is idempotent", () => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-test-"));
    const repository = mkdtempSync(join(tmpdir(), "model-telemetry-repo-"));
    try {
      execFileSync("git", ["init", "--quiet", repository]);
      execFileSync("git", ["-C", repository, "remote", "add", "origin", "https://github.com/example/repo.git"]);
      const environment = {
        ...process.env,
        TRACER_MODEL_TELEMETRY_ROOT: root,
        TRACER_REVIEWER_LOGINS: "",
        CRUSH_SESSION_ID: "session-1",
        CRUSH_CWD: repository,
      };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: environment });
      const markerPath = join(root, "sessions", "session-1.json");
      const firstMarker = readFileSync(markerPath, "utf8");
      execFileSync("bun", [telemetryCli, "mark", "--cwd", "/missing"], { cwd: repository, env: environment });
      expect(readdirSync(join(root, "sessions"))).toEqual(["session-1.json"]);
      expect(readFileSync(markerPath, "utf8")).toBe(firstMarker);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

describe("Crush sync read limits and failures", () => {
  function setup(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    mkdirSync(home);
    mkdirSync(bin);
    mkdirSync(repository);
    initGitFixture(repository, "issue-331");
    writeGhStub(bin, []);
    const environment = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      TRACER_MODEL_TELEMETRY_ROOT: telemetryRoot,
      TRACER_REVIEWER_LOGINS: "reviewer",
      TRACER_OPENCODE_STORE: join(root, "missing.db"),
    };
    return { root, home, bin, repository, telemetryRoot, environment };
  }

  function writeCrushProgram(bin: string, source: string): void {
    const program = join(bin, "crush-program.mjs");
    writeFileSync(program, source);
    const crushPath = join(bin, "crush");
    writeFileSync(crushPath, `#!/bin/sh\nexec '${process.execPath}' '${program}' "$@"\n`);
    chmodSync(crushPath, 0o755);
  }

  function markCrush(environment: NodeJS.ProcessEnv, repository: string, sessionId: string): void {
    execFileSync(process.execPath, [telemetryCli, "mark"], {
      cwd: repository,
      env: { ...environment, CRUSH_SESSION_ID: sessionId, CRUSH_CWD: repository },
    });
  }

  const failingCrushPrograms: Record<string, { reason: string; body: string }> = {
    "output over the new limit": {
      reason: "output limit exceeded",
      body: `process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.stderr.write("crush-stderr-marker-over-limit\\n");
  const pad = "x".repeat(17 * 1024 * 1024);
  process.stdout.write(JSON.stringify({ marker: "crush-stdout-marker-over-limit", meta: { cost: 0.2 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-over-limit", text: pad }] }));`,
    },
    "nonzero exit": {
      reason: "nonzero exit code",
      body: `process.stderr.write("crush-stderr-marker-nonzero\\n");
  process.stdout.write("crush-stdout-marker-nonzero\\n");
  process.exit(7);`,
    },
    "invalid JSON": {
      reason: "invalid JSON",
      body: `process.stderr.write("crush-stderr-marker-invalid-json\\n");
  process.stdout.write('{"marker":"crush-stdout-marker-invalid-json","messages":[bad');`,
    },
  };

  function crushProgramForBadAndHealthy(badBody: string): string {
    return `const id = process.argv.at(-2);
if (id === "bad") {
  ${badBody}
} else if (id === "healthy") {
  process.stdout.write(JSON.stringify({ meta: { cost: 0.1 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-healthy" }] }));
} else {
  process.exit(1);
}
`;
  }

  test("records a Crush session whose valid JSON is over 1,048,576 bytes", () => {
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-large-session-");
    try {
      writeCrushProgram(
        bin,
        `const pad = "x".repeat(1_100_000);
process.stdout.write(JSON.stringify({ meta: { cost: 0.2, prompt_tokens: 1200, completion_tokens: 50, total_tokens: 1300 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-big", provider: "provider-a", text: pad }] }));
`,
      );
      markCrush(environment, repository, "big-session");
      const result = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(result.status).toBe(0);
      const records = readAttemptRecords(telemetryRoot);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId: "big-session",
        harness: "crush",
        observedModel: { status: "known", value: "model-big" },
      });
      expect(result.stdout).toContain("Synced 1 attempt(s)");
      expect(result.stderr).not.toContain("could not read Crush session");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("links a PR from a gh pr view response over 1,048,576 bytes", () => {
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-large-pr-view-");
    try {
      const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const pullRequest = samplePullRequest({ number: 12, headRefOid: head, body: "x".repeat(1_100_000) });
      const prViewPath = join(root, "pr-view.json");
      writeFileSync(prViewPath, JSON.stringify(pullRequest));
      expect(readFileSync(prViewPath).length).toBeGreaterThan(1_048_576);
      const ghPath = join(bin, "gh");
      writeFileSync(ghPath, `#!/bin/sh
case "$*" in
  *"pr view 12 "*) cat '${prViewPath}' ;;
  *"pr list"*) printf '%s\\n' '[]' ;;
  *"commits/"*) printf '%s\\n' '[{"number":12,"headSha":"${head}"}]' ;;
  *) printf '%s\\n' '[]' ;;
esac
`);
      chmodSync(ghPath, 0o755);
      writeCrushProgram(bin, `process.stdout.write(JSON.stringify({ meta: { cost: 0.2 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-a" }] }));\n`);
      markCrush(environment, repository, "linked-session");
      const result = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(result.status).toBe(0);
      const records = readAttemptRecords(telemetryRoot);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ sessionId: "linked-session", prNumber: 12, repo: "sample-owner/example" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(Object.keys(failingCrushPrograms))("reports a distinct reason for %s while other sessions still sync", (label) => {
    const fixture = failingCrushPrograms[label]!;
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-reason-");
    try {
      writeCrushProgram(bin, crushProgramForBadAndHealthy(fixture.body));
      markCrush(environment, repository, "bad");
      markCrush(environment, repository, "healthy");
      const result = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("warning: could not read Crush session bad in ");
      expect(result.stderr).toContain(`: ${fixture.reason}\n`);
      expect(result.stdout).toContain("Synced 1 attempt(s)");
      expect(result.stdout).toContain("Unreadable sessions: 1");
      const records = readAttemptRecords(telemetryRoot);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId: "healthy",
        observedModel: { status: "known", value: "model-healthy" },
      });
      expect(result.stderr).not.toContain("crush-stdout-marker");
      expect(result.stderr).not.toContain("crush-stderr-marker");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a missing executable while an OpenCode session still syncs", () => {
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-missing-exe-");
    try {
      const storePath = join(root, "opencode.db");
      const model = { id: "oc-model", providerID: "oc-provider", variant: "low" };
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "opencode-healthy", directory: repository, model }],
        messages: [{ id: "oc-m1", sessionId: "opencode-healthy", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model } }],
      });
      markCrush(environment, repository, "missing-crush");
      const emptyBin = join(root, "empty-bin");
      mkdirSync(emptyBin);
      const result = spawnSync(process.execPath, [telemetryCli, "sync"], {
        cwd: root,
        encoding: "utf8",
        env: { ...environment, TRACER_OPENCODE_STORE: storePath, PATH: emptyBin },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("warning: could not read Crush session missing-crush in ");
      expect(result.stderr).toContain(": executable missing\n");
      expect(result.stdout).toContain("Unreadable sessions: 1");
      const records = readAttemptRecords(telemetryRoot);
      expect(records.map((record) => [record.sessionId, record.harness])).toEqual([["opencode-healthy", "opencode"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps session output and stderr marker text out of warnings and ledgers", () => {
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-marker-leak-");
    try {
      const markers = [
        "crush-stdout-marker-over-limit",
        "crush-stderr-marker-over-limit",
        "crush-stdout-marker-nonzero",
        "crush-stderr-marker-nonzero",
        "crush-stdout-marker-invalid-json",
        "crush-stderr-marker-invalid-json",
        "crush-stdout-marker-healthy",
        "crush-stderr-marker-healthy",
      ];
      writeCrushProgram(
        bin,
        `const id = process.argv.at(-2);
const markers = ${JSON.stringify(markers)};
if (id === "over-limit") {
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.stderr.write(markers[1] + "\\n");
  const pad = "x".repeat(17 * 1024 * 1024);
  process.stdout.write(JSON.stringify({ marker: markers[0], meta: { cost: 0.2 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-over", text: pad }] }));
} else if (id === "nonzero") {
  process.stderr.write(markers[3] + "\\n");
  process.stdout.write(markers[2] + "\\n");
  process.exit(9);
} else if (id === "invalid-json") {
  process.stderr.write(markers[5] + "\\n");
  process.stdout.write(markers[4] + " {\\"messages\\": [not-json");
} else if (id === "healthy") {
  process.stderr.write(markers[7] + "\\n");
  process.stdout.write(JSON.stringify({ meta: { cost: 0.1 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "model-healthy", text: markers[6] }] }));
} else {
  process.exit(1);
}
`,
      );
      for (const id of ["over-limit", "nonzero", "invalid-json", "healthy"]) markCrush(environment, repository, id);
      const result = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain(": output limit exceeded\n");
      expect(result.stderr).toContain(": nonzero exit code\n");
      expect(result.stderr).toContain(": invalid JSON\n");
      expect(result.stdout).toContain("Synced 1 attempt(s)");
      expect(result.stdout).toContain("Unreadable sessions: 3");
      const records = readAttemptRecords(telemetryRoot);
      expect(records.map((record) => record.sessionId)).toEqual(["healthy"]);
      const ledgers = recursiveFiles(telemetryRoot).map((path) => readFileSync(path, "utf8"));
      const combined = [result.stdout, result.stderr, ...ledgers].join("\n");
      expect(combined).toContain("model-healthy");
      for (const marker of markers) expect(combined).not.toContain(marker);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps an earlier ledger record when its session becomes unreadable", () => {
    const { root, bin, repository, telemetryRoot, environment } = setup("crush-keep-previous-");
    try {
      writeCrushProgram(
        bin,
        `process.stdout.write(JSON.stringify({ meta: { cost: 0.3 }, messages: [{ role: "assistant", created: "2026-10-01T10:00:00Z", model: "earlier-model" }] }));\n`,
      );
      markCrush(environment, repository, "kept");
      const first = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(first.status).toBe(0);
      const firstLedger = readFileSync(join(telemetryRoot, "attempts.jsonl"), "utf8");
      const original = readAttemptRecords(telemetryRoot);
      expect(original).toHaveLength(1);
      expect(original[0]).toMatchObject({
        sessionId: "kept",
        observedModel: { status: "known", value: "earlier-model" },
      });

      writeCrushProgram(bin, `process.stdout.write("not JSON");\n`);
      const second = spawnSync(process.execPath, [telemetryCli, "sync"], { cwd: root, encoding: "utf8", env: environment });
      expect(second.status).toBe(0);
      expect(second.stderr).toContain("warning: could not read Crush session kept in ");
      expect(second.stderr).toContain(": invalid JSON\n");
      expect(second.stdout).toContain("Unreadable sessions: 1");
      expect(readFileSync(join(telemetryRoot, "attempts.jsonl"), "utf8")).toBe(firstLedger);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("report", () => {
  test("includes failures without a linked PR in the unsuccessful session total", () => {
    const root = mkdtempSync(join(tmpdir(), "model-telemetry-report-"));
    try {
      writeFileSync(join(root, "attempts.jsonl"), [
        JSON.stringify(attempt({ successful: false })),
        JSON.stringify(attempt({ sessionId: "unlinked-report", repo: null, prNumber: null, successful: false })),
      ].join("\n") + "\n");
      writeFileSync(join(root, "reviews.jsonl"), "");
      const output = execFileSync("bun", [telemetryCli, "report", "--no-sync"], {
        encoding: "utf8",
        env: { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: root, TRACER_REVIEWER_LOGINS: "reviewer" },
      });
      expect(output).toContain("Unsuccessful sessions:       2");
      expect(output).toContain("Unlinked unsuccessful:       1");
      const jsonOutput = execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], {
        encoding: "utf8",
        env: { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: root, TRACER_REVIEWER_LOGINS: "reviewer" },
      });
      expect(JSON.parse(jsonOutput).unsuccessfulSessions).toEqual({ total: 2, unlinked: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pull request body", () => {
  test("keeps the closing issue reference when regenerating evidence", () => {
    const body = [
      "Closes #301",
      "",
      "## Summary",
      "```text",
      "telemetry marker -> local ledgers",
      "```",
      "",
      "## Evidence",
      "- Head SHA: 0000000000000000000000000000000000000000",
      "",
      "## Merge Danger",
      "Door: two-way",
      "Blast Radius: Local telemetry can be removed without changing any service.",
      "",
      "## Docs",
      "README updated with new outcome semantics.",
    ].join("\n");
    expect(validatePrBody(body, "0000000000000000000000000000000000000000")).toEqual([]);
  });
});

describe("median", () => {
  test("returns null for empty and midpoint for odd/even samples", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

const BASE_TIME = Date.parse("2026-11-01T10:00:00Z");

type SessionFixtureInput = {
  id: string;
  parentId?: string | null;
  directory: string;
  title?: string;
  version?: string;
  model?: { id: string; providerID?: string; variant?: string } | null;
  cost?: number;
  tokens?: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number };
  timeCreated?: number;
  timeUpdated?: number;
};

function sessionFixtureRow(session: SessionFixtureInput) {
  return {
    id: session.id,
    parent_id: session.parentId ?? null,
    directory: session.directory,
    title: session.title ?? null,
    version: session.version ?? "2.5.1",
    model: JSON.stringify(session.model ?? null),
    cost: session.cost ?? 0,
    tokens_input: session.tokens?.input ?? 0,
    tokens_output: session.tokens?.output ?? 0,
    tokens_reasoning: session.tokens?.reasoning ?? 0,
    tokens_cache_read: session.tokens?.cacheRead ?? 0,
    tokens_cache_write: session.tokens?.cacheWrite ?? 0,
    time_created: session.timeCreated ?? BASE_TIME,
    time_updated: session.timeUpdated ?? BASE_TIME,
  };
}

function writeOpenCodeFixture(
  path: string,
  fixture: {
    sessions: SessionFixtureInput[];
    messages?: Array<{ id: string; sessionId: string; type: string; seq: number; timeCreated: number; data: unknown }>;
    parts?: Array<{ messageId: string; sessionId: string; ordinal: number; type: string; timeCreated?: number; data: unknown }>;
  },
): void {
  const db = new Database(path, { create: true });
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id text PRIMARY KEY,
        parent_id text,
        directory text NOT NULL,
        title text,
        version text NOT NULL,
        model text,
        cost real NOT NULL DEFAULT 0,
        tokens_input integer NOT NULL DEFAULT 0,
        tokens_output integer NOT NULL DEFAULT 0,
        tokens_reasoning integer NOT NULL DEFAULT 0,
        tokens_cache_read integer NOT NULL DEFAULT 0,
        tokens_cache_write integer NOT NULL DEFAULT 0,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      );
      CREATE TABLE session_message (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        type text NOT NULL,
        seq integer NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      );
      CREATE TABLE session_part (
        message_id text NOT NULL,
        session_id text NOT NULL,
        ordinal integer NOT NULL,
        type text NOT NULL,
        call_id text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL,
        PRIMARY KEY (message_id, ordinal)
      );
    `);
    const insertSession = db.prepare(
      `INSERT INTO session_v2 (id, parent_id, directory, title, version, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const session of fixture.sessions) {
      const row = sessionFixtureRow(session);
      insertSession.run(
        row.id, row.parent_id, row.directory, row.title, row.version, row.model, row.cost,
        row.tokens_input, row.tokens_output, row.tokens_reasoning, row.tokens_cache_read, row.tokens_cache_write,
        row.time_created, row.time_updated,
      );
    }
    const insertMessage = db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const message of fixture.messages ?? []) {
      insertMessage.run(message.id, message.sessionId, message.type, message.seq, message.timeCreated, message.timeCreated, JSON.stringify(message.data));
    }
    const insertPart = db.prepare(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const part of fixture.parts ?? []) {
      insertPart.run(part.messageId, part.sessionId, part.ordinal, part.type, null, part.timeCreated ?? BASE_TIME, part.timeCreated ?? BASE_TIME, JSON.stringify(part.data));
    }
  } finally {
    db.close();
  }
}

function writeGhStub(
  bin: string,
  pullRequests: unknown[],
  issueState = "OPEN",
  defaultBranch: string | null = "main",
  defaultBranchByRepo: Record<string, string> = {},
  // The pull requests that contain a commit, as repos/OWNER/REPO/commits/SHA/pulls
  // lists them. A bare number is one PR whose head is not checked.
  commitPulls: number | Array<{ number: number; headSha: string }> | null = null,
  lookupOverrides: { branch?: string | null; commit?: string | null } = {},
): void {
  const commitPullList = commitPulls === null
    ? []
    : typeof commitPulls === "number"
      ? [{ number: commitPulls, headSha: "" }]
      : commitPulls;
  const ghPath = join(bin, "gh");
  const prViews = pullRequests
    .map((pullRequest) => {
      const number = (pullRequest as { number?: unknown }).number;
      return typeof number === "number"
        ? `      *"pr view ${number} "*) printf '%s\\n' '${JSON.stringify(pullRequest)}' ;;\n`
        : "";
    })
    .join("");
  const repoDefaults = Object.entries(defaultBranchByRepo)
    .map(([repo, branch]) => `  *"api repos/${repo} "*) printf '%s\\n' '${branch}' ;;\n`)
    .join("");
  const lookupResponse = (override: string | null | undefined, fallback: unknown): string =>
    override === null ? "exit 1" : `printf '%s\\n' '${override ?? JSON.stringify(fallback)}'`;
  writeFileSync(
    ghPath,
    `#!/bin/sh
case "$*" in
  *"actions/variables?per_page=100 --paginate --slurp"*) printf '%s\\n' "[{\\"total_count\\":1,\\"variables\\":[{\\"name\\":\\"TRACER_REVIEWER_LOGINS\\",\\"value\\":\\"$TRACER_REVIEWER_LOGINS\\"}]}]" ;;
  *"pr list"*) ${lookupResponse(lookupOverrides.branch, pullRequests)} ;;
  *"pr view"*)
    case "$*" in
${prViews}      *) printf '%s\\n' 'null' ;;
    esac
    ;;
  *"issue view"*) printf '%s\\n' '${issueState}' ;;
  *"api repos/"*"/commits/"*"--paginate"*"--slurp"*) ${lookupResponse(lookupOverrides.commit, [commitPullList.map(({ number, headSha }) => ({ number, head: { sha: headSha } }))])} ;;
  *"api repos/"*"/commits/"*) ${lookupResponse(lookupOverrides.commit, commitPullList)} ;;
${repoDefaults}  *"api repos/"*) printf '%s\\n' '${defaultBranch ?? ""}' ;;
  *) printf '%s\\n' 'null' ;;
esac
`,
  );
  chmodSync(ghPath, 0o755);
}

function initPolicyRepo(directory: string, repo: string, branch: string): void {
  initGitFixture(directory, branch);
  execFileSync("git", ["-C", directory, "remote", "set-url", "origin", `https://github.com/${repo}.git`]);
  execFileSync("git", ["-C", directory, "update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
  execFileSync("git", ["-C", directory, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`]);
}

function writePolicyGhStub(
  bin: string,
  repositories: Record<string, { policy: "reviewer" | "other" | "malformed" | "denied" | "ambiguous" | "incomplete" | "empty" | "missing"; pullRequests: unknown[] }>,
  lookupLog: string,
  base?: { pullRequests: unknown[] },
): void {
  const cases = Object.entries(repositories).map(([repo, fixture]) => {
    const variable = { name: "TRACER_REVIEWER_LOGINS", value: fixture.policy === "empty" ? "" : fixture.policy };
    const unrelated = { name: "UNRELATED", value: "fake-token-value" };
    const page = (total_count: number, variables: typeof variable[]) => ({ total_count, variables });
    const listing = {
      reviewer: JSON.stringify([page(2, [unrelated]), page(2, [variable])]),
      other: JSON.stringify([page(1, [variable])]),
      empty: JSON.stringify([page(1, [variable])]),
      missing: JSON.stringify([page(1, [unrelated])]),
      incomplete: JSON.stringify([page(2, [unrelated])]),
      malformed: "{malformed-policy",
      denied: null,
      ambiguous: null,
    }[fixture.policy];
    const denial = fixture.policy === "denied" ? "Resource not accessible by integration" : "Not Found";
    const failure = `printf '%s\\n' '{"message":"${denial}","status":"404","detail":"fake-token-value"}'; printf '%s\\n' 'gh: ${denial} (HTTP 404)' >&2; exit 1`;
    const policy = listing === null ? failure : `printf '%s\\n' '${listing}'`;
    const pullLists = fixture.pullRequests.map((pullRequest) => {
      const pull = pullRequest as { headRefName?: string };
      return `  *"pr list"*"${repo}"*"${pull.headRefName}"*"--json"*) printf '%s\\n' '${JSON.stringify([pullRequest])}' ;;\n`;
    }).join("");
    return `  *"repos/${repo}/actions/variables?per_page=100 --paginate --slurp"*) printf '%s\\n' '${repo}' >> '${lookupLog}'; ${policy} ;;\n` +
      `  *"repos/${repo}/actions/variables/TRACER_REVIEWER_LOGINS"*) ${failure} ;;\n` +
      `${pullLists}` +
      `  *"pr view"*"${repo}"*) printf '%s\\n' 'null' ;;\n` +
      `  *"api repos/${repo} "*) printf '%s\\n' 'main' ;;\n`;
  }).join("");
  const ghPath = join(bin, "gh");
  const baseList = base ? `  *"pr list"*) printf '%s\\n' '${JSON.stringify(base.pullRequests)}' ;;\n` : "";
  writeFileSync(ghPath, `#!/bin/sh\ncase "$*" in\n${cases}${baseList}  *"issue view"*) printf '%s\\n' 'OPEN' ;;\n  *"commits/"*) printf '%s\\n' '[]' ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(ghPath, 0o755);
}

function initGitFixture(directory: string, branch = "issue-331"): void {
  execFileSync("git", ["init", "--quiet", "--initial-branch", "main", directory]);
  execFileSync("git", ["-C", directory, "remote", "add", "origin", "https://github.com/sample-owner/example.git"]);
  execFileSync("git", ["-C", directory, "config", "user.email", "fixture@example.com"]);
  execFileSync("git", ["-C", directory, "config", "user.name", "Fixture"]);
  writeFileSync(join(directory, "README.md"), "fixture\n");
  execFileSync("git", ["-C", directory, "add", "README.md"]);
  execFileSync("git", ["-C", directory, "commit", "--quiet", "-m", "fixture"]);
  if (branch !== "main") execFileSync("git", ["-C", directory, "checkout", "--quiet", "-b", branch]);
}

function initForeignCheckout(directory: string, defaultBranch = "master"): void {
  execFileSync("git", ["init", "--quiet", "--initial-branch", defaultBranch, directory]);
  execFileSync("git", ["-C", directory, "remote", "add", "origin", "https://github.com/unrelated-owner/foreign.git"]);
  execFileSync("git", ["-C", directory, "config", "user.email", "fixture@example.com"]);
  execFileSync("git", ["-C", directory, "config", "user.name", "Fixture"]);
  writeFileSync(join(directory, "FOREIGN.md"), "foreign\n");
  execFileSync("git", ["-C", directory, "add", "FOREIGN.md"]);
  execFileSync("git", ["-C", directory, "commit", "--quiet", "-m", "foreign"]);
  execFileSync("git", ["-C", directory, "update-ref", `refs/remotes/origin/${defaultBranch}`, "HEAD"]);
  execFileSync("git", ["-C", directory, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${defaultBranch}`]);
}

function readAttemptRecords(root: string): Array<Record<string, any>> {
  return readFileSync(join(root, "attempts.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function recursiveFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files.push(...recursiveFiles(path));
    else files.push(path);
  }
  return files;
}

function openCodeEnvironment(
  root: string,
  bin: string,
  home: string,
  storePath: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TRACER_MODEL_TELEMETRY_ROOT: root,
    TRACER_REVIEWER_LOGINS: "",
    TRACER_OPENCODE_STORE: storePath,
    ...extra,
  };
}

function samplePullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    state: "OPEN",
    mergedAt: null,
    headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    headRefName: "issue-331",
    body: "",
    closingIssuesReferences: [],
    comments: [],
    ...overrides,
  };
}

describe("OpenCode store sync", () => {
  test("records parent, subagent and non-Git sessions as opencode harness records", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-sync-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const outside = join(root, "outside");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      mkdirSync(outside);
      initGitFixture(repository);
      writeGhStub(bin, [samplePullRequest()]);
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "parent-session", directory: repository, version: "2.5.1", model: { id: "model-a", providerID: "provider-a", variant: "low" }, cost: 0.5, tokens: { input: 1200, output: 300, reasoning: 200, cacheRead: 100, cacheWrite: 50 } },
          { id: "child-session", parentId: "parent-session", directory: repository, version: "2.5.1", model: { id: "model-a", providerID: "provider-a", variant: "low" } },
          { id: "outside-session", directory: outside, version: "2.5.1", model: { id: "model-b", providerID: "provider-b", variant: "high" } },
        ],
        messages: [
          { id: "m1", sessionId: "parent-session", type: "user", seq: 1, timeCreated: BASE_TIME, data: { text: "operator prompt" } },
          { id: "m2", sessionId: "parent-session", type: "assistant", seq: 2, timeCreated: BASE_TIME + 5000, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME + 5000, completed: BASE_TIME + 15000 } } },
          { id: "m3", sessionId: "parent-session", type: "compaction", seq: 3, timeCreated: BASE_TIME + 20000, data: {} },
          { id: "m4", sessionId: "parent-session", type: "assistant", seq: 4, timeCreated: BASE_TIME + 25000, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME + 25000, completed: BASE_TIME + 45000 } } },
          { id: "m5", sessionId: "child-session", type: "assistant", seq: 1, timeCreated: BASE_TIME + 6000, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME + 6000, completed: BASE_TIME + 9000 } } },
          { id: "m6", sessionId: "outside-session", type: "assistant", seq: 1, timeCreated: BASE_TIME + 7000, data: { model: { id: "model-b", providerID: "provider-b", variant: "high" }, time: { created: BASE_TIME + 7000, completed: BASE_TIME + 8000 } } },
        ],
        parts: [
          { messageId: "m2", sessionId: "parent-session", ordinal: 1, type: "tool", data: { name: "read", state: { status: "completed" } } },
          { messageId: "m4", sessionId: "parent-session", ordinal: 1, type: "tool", data: { name: "bash", state: { status: "error" } } },
          { messageId: "m5", sessionId: "child-session", ordinal: 1, type: "text", data: { text: "ignored" } },
        ],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });

      const records = readAttemptRecords(telemetryRoot);
      expect(records).toHaveLength(3);
      expect(records.every((record) => record.harness === "opencode" && record.harnessVersion === "2.5.1")).toBe(true);
      const byId = new Map(records.map((record) => [record.sessionId, record]));
      const parent = byId.get("parent-session");
      const child = byId.get("child-session");
      const outsideRecord = byId.get("outside-session");
      expect(parent).toMatchObject({
        parentSessionId: null,
        repo: "sample-owner/example",
        branch: "issue-331",
        prNumber: 12,
        observedModel: { status: "known", value: "model-a" },
        observedProvider: { status: "known", value: "provider-a" },
        observedReasoningEffort: { status: "known", value: "low" },
        assistantMessages: 2,
        toolCalls: 2,
        toolErrors: 1,
        compactionCount: 1,
        operatorMessages: 1,
        firstAt: new Date(BASE_TIME).toISOString(),
        lastAt: new Date(BASE_TIME + 45000).toISOString(),
        wallSeconds: 45,
        activeSeconds: 30,
        recordedCost: 0.5,
        cumulativeInputTokens: 1200,
        cumulativeOutputTokens: 300,
        cumulativeReasoningTokens: 200,
        cumulativeCacheReadTokens: 100,
        cumulativeCacheWriteTokens: 50,
      });
      expect(parent?.contextPromptTokens).toBeNull();
      expect(parent?.lastStepCompletionTokens).toBeNull();
      expect(parent?.contextTotalTokens).toBeNull();
      expect(child).toMatchObject({
        parentSessionId: "parent-session",
        operatorMessages: null,
        harness: "opencode",
      });
      expect(outsideRecord).toMatchObject({
        repo: null,
        prNumber: null,
        parentSessionId: null,
        observedModel: { status: "known", value: "model-b" },
        observedReasoningEffort: { status: "known", value: "high" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("counts OpenCode 2.5.1 subagent tool calls", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-subagent-tool-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "subagent-tool-session", directory: repository, version: "2.5.1", model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{
          id: "subagent-message",
          sessionId: "subagent-tool-session",
          type: "assistant",
          seq: 1,
          timeCreated: BASE_TIME,
          data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME, completed: BASE_TIME + 1000 } },
        }],
        parts: [
          { messageId: "subagent-message", sessionId: "subagent-tool-session", ordinal: 1, type: "tool", data: { name: "read", state: { status: "completed" } } },
          { messageId: "subagent-message", sessionId: "subagent-tool-session", ordinal: 2, type: "tool", data: { name: "subagent", state: { status: "completed" } } },
        ],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "subagent-tool-session",
        harnessVersion: "2.5.1",
        toolCalls: 2,
        subagentCalls: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("records OpenCode skill names from skill tool parts, skill messages and user attachments", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-skills-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    const sentinel = "sentinel-opencode-skill-content-9c2e";
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      const model = { id: "model-a", providerID: "provider-a", variant: "max" };
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "skill-session", directory: repository, model },
          { id: "no-skill-session", directory: repository, model },
        ],
        messages: [
          {
            id: "k1",
            sessionId: "skill-session",
            type: "user",
            seq: 1,
            timeCreated: BASE_TIME,
            data: {
              text: `${sentinel}-prompt`,
              skills: [
                { id: `${sentinel}-attached-id`, name: "tdd", text: `${sentinel}-attached-text` },
                { id: `${sentinel}-attached-id-2`, name: "from-issue" },
                { id: `${sentinel}-array-name`, name: [`${sentinel}-attached-array-name`] },
                { id: `${sentinel}-object-name`, name: { text: `${sentinel}-attached-object-name` } },
                JSON.stringify({ name: `${sentinel}-encoded-attachment` }),
              ],
            },
          },
          {
            id: "k2",
            sessionId: "skill-session",
            type: "skill",
            seq: 2,
            timeCreated: BASE_TIME + 1000,
            data: { skill: `${sentinel}-activated-id`, name: "diagnosing-bugs", text: `${sentinel}-activated-text` },
          },
          {
            id: "k2-bad",
            sessionId: "skill-session",
            type: "skill",
            seq: 3,
            timeCreated: BASE_TIME + 1200,
            data: { skill: "invalid-name-id", name: { text: `${sentinel}-message-object-name` } },
          },
          {
            id: "k2-valid",
            sessionId: "skill-session",
            type: "skill",
            seq: 4,
            timeCreated: BASE_TIME + 1500,
            data: { skill: "diagnosing-bugs-id", name: "diagnosing-bugs", text: "skill body text" },
          },
          {
            id: "k3",
            sessionId: "skill-session",
            type: "assistant",
            seq: 5,
            timeCreated: BASE_TIME + 2000,
            data: { model, time: { created: BASE_TIME + 2000, completed: BASE_TIME + 5000 } },
          },
          {
            id: "n1",
            sessionId: "no-skill-session",
            type: "assistant",
            seq: 1,
            timeCreated: BASE_TIME,
            data: { model, time: { created: BASE_TIME, completed: BASE_TIME + 1000 } },
          },
        ],
        parts: [
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 1,
            type: "tool",
            data: {
              name: "skill",
              state: {
                status: "completed",
                input: { id: `${sentinel}-input-id` },
                output: { directory: `${sentinel}-directory`, content: `${sentinel}-output` },
                metadata: { name: { input: `${sentinel}-tool-input-name` }, directory: `${sentinel}-directory` },
              },
            },
          },
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 2,
            type: "tool",
            data: { name: "skill", state: { status: "completed", input: { id: "repeat" }, metadata: { name: "tdd" } } },
          },
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 3,
            type: "tool",
            data: { name: "skill", state: { status: "error", input: { id: "missing-skill" }, metadata: { name: "failed-load" } } },
          },
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 4,
            type: "tool",
            data: { name: "skill", state: { status: "completed", input: { id: "input-only-skill" } } },
          },
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 5,
            type: "tool",
            data: { name: "read", state: { status: "completed", metadata: { name: "not-a-skill" } } },
          },
          {
            messageId: "k3",
            sessionId: "skill-session",
            ordinal: 6,
            type: "tool",
            data: { name: "skill", state: { status: "completed", input: { id: "codebase-design" }, metadata: { name: "codebase-design" } } },
          },
          {
            messageId: "n1",
            sessionId: "no-skill-session",
            ordinal: 1,
            type: "tool",
            data: { name: "read", state: { status: "completed" } },
          },
        ],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const byId = new Map(readAttemptRecords(telemetryRoot).map((record) => [record.sessionId, record]));
      expect(byId.get("skill-session")?.skills).toEqual(["codebase-design", "diagnosing-bugs", "from-issue", "tdd"]);
      expect(byId.get("skill-session")?.toolCalls).toBe(6);
      expect(byId.get("no-skill-session")?.skills).toEqual([]);
      for (const file of recursiveFiles(telemetryRoot)) {
        expect(readFileSync(file, "utf8")).not.toContain(sentinel);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("derives wall time from assistant completion for a single-message session", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-single-message-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "single-message", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{
          id: "single",
          sessionId: "single-message",
          type: "assistant",
          seq: 1,
          timeCreated: BASE_TIME,
          data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME, completed: BASE_TIME + 10000 } },
        }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "single-message",
        firstAt: new Date(BASE_TIME).toISOString(),
        lastAt: new Date(BASE_TIME + 10000).toISOString(),
        wallSeconds: 10,
        activeSeconds: 10,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ignores later timeUpdated when message times exist and keeps review attachment", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-late-updated-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    const reviewCreatedAt = new Date(BASE_TIME + 60000).toISOString();
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository);
      const verdict = [
        "## review-gate: needs-fix",
        "head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "review-round: 0",
        "reviewed-files: 1",
        "blocking-set: src/a.ts",
        "next-action: from-pr-review https://github.com/sample-owner/example/pull/12",
      ].join("\n");
      writeGhStub(bin, [samplePullRequest({
        comments: [{ author: { login: "reviewer" }, body: verdict, createdAt: reviewCreatedAt }],
      })]);
      writeOpenCodeFixture(storePath, {
        sessions: [{
          id: "late-updated-session",
          directory: repository,
          model: { id: "model-a", providerID: "provider-a", variant: "low" },
          timeCreated: BASE_TIME,
          timeUpdated: BASE_TIME + 3600000,
        }],
        messages: [{
          id: "late-updated-message",
          sessionId: "late-updated-session",
          type: "assistant",
          seq: 1,
          timeCreated: BASE_TIME,
          data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, time: { created: BASE_TIME, completed: BASE_TIME + 30000 } },
        }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath, { TRACER_REVIEWER_LOGINS: "reviewer" });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const records = readAttemptRecords(telemetryRoot);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId: "late-updated-session",
        firstAt: new Date(BASE_TIME).toISOString(),
        lastAt: new Date(BASE_TIME + 30000).toISOString(),
        wallSeconds: 30,
        activeSeconds: 30,
      });
      const reviewRecords = readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const lifecycle = buildTaskLifecycle(records as unknown as AttemptRecord[], reviewRecords as ReviewEvent[])[0];
      expect(lifecycle.attempts[0].review?.commentedAt).toBe(reviewCreatedAt);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("records per-session effort and marks a two-model message session as mixed", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-effort-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "low-session", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } },
          { id: "high-session", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "high" } },
          { id: "mixed-session", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } },
        ],
        messages: [
          { id: "a1", sessionId: "low-session", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } },
          { id: "b1", sessionId: "high-session", type: "assistant", seq: 1, timeCreated: BASE_TIME + 1000, data: { model: { id: "model-a", providerID: "provider-a", variant: "high" } } },
          { id: "c1", sessionId: "mixed-session", type: "assistant", seq: 1, timeCreated: BASE_TIME + 2000, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } },
          { id: "c2", sessionId: "mixed-session", type: "assistant", seq: 2, timeCreated: BASE_TIME + 3000, data: { model: { id: "model-b", providerID: "provider-b", variant: "high" } } },
        ],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const byId = new Map(readAttemptRecords(telemetryRoot).map((record) => [record.sessionId, record]));
      expect(byId.get("low-session")?.observedReasoningEffort).toEqual({ status: "known", value: "low" });
      expect(byId.get("high-session")?.observedReasoningEffort).toEqual({ status: "known", value: "high" });
      expect(byId.get("mixed-session")?.observedModel).toEqual({ status: "mixed", values: ["model-a", "model-b"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("opens the store read-only, keeps ledgers identical on repeat sync and leaks no content", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-readonly-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    const sentinel = "sentinel-opencode-content-7f3d";
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository);
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "secret-session", directory: repository, title: `${sentinel}-title`, model: { id: "model-a", providerID: "provider-a", variant: "low" } },
        ],
        messages: [
          { id: "s1", sessionId: "secret-session", type: "user", seq: 1, timeCreated: BASE_TIME, data: { text: `${sentinel}-prompt` } },
          { id: "s2", sessionId: "secret-session", type: "assistant", seq: 2, timeCreated: BASE_TIME + 1000, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" }, content: [{ type: "text", text: `${sentinel}-message` }] } },
        ],
        parts: [
          { messageId: "s2", sessionId: "secret-session", ordinal: 1, type: "tool", data: { name: "bash", state: { status: "completed", input: { command: `${sentinel}-input` }, content: `${sentinel}-output` } } },
        ],
      });
      const storeBefore = readFileSync(storePath);
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const firstAttempts = readFileSync(join(telemetryRoot, "attempts.jsonl"), "utf8");
      const firstReviews = readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8");
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readFileSync(join(telemetryRoot, "attempts.jsonl"), "utf8")).toBe(firstAttempts);
      expect(readFileSync(join(telemetryRoot, "reviews.jsonl"), "utf8")).toBe(firstReviews);
      expect(readFileSync(storePath).equals(storeBefore)).toBe(true);
      for (const file of recursiveFiles(telemetryRoot)) {
        expect(readFileSync(file, "utf8")).not.toContain(sentinel);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps branch, PR and outcome after the session worktree is deleted", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-deleted-worktree-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const worktree = join(root, "worktree");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      execFileSync("git", ["-C", repository, "worktree", "add", "--quiet", "-b", "issue-400", worktree]);
      writeGhStub(bin, [samplePullRequest({ number: 400, headRefName: "issue-400", state: "MERGED", mergedAt: "2026-11-02T00:00:00Z", closingIssuesReferences: [{ number: 400 }] })]);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "worktree-session", directory: worktree, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "w1", sessionId: "worktree-session", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const first = readAttemptRecords(telemetryRoot)[0];
      expect(first).toMatchObject({ branch: "issue-400", prNumber: 400, prState: "MERGED", prMergedAt: "2026-11-02T00:00:00Z" });

      rmSync(worktree, { recursive: true, force: true });
      writeGhStub(bin, []);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const second = readAttemptRecords(telemetryRoot)[0];
      expect(second).toMatchObject({
        sessionId: "worktree-session",
        branch: "issue-400",
        prNumber: 400,
        prState: "MERGED",
        prMergedAt: "2026-11-02T00:00:00Z",
        issueNumbers: [400],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps prior PR identity when a deleted worktree's branch has a newer PR", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-deleted-newer-pr-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const worktree = join(root, "worktree");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      execFileSync("git", ["-C", repository, "worktree", "add", "--quiet", "-b", "issue-400", worktree]);
      const merged = samplePullRequest({
        number: 400,
        headRefName: "issue-400",
        state: "MERGED",
        mergedAt: "2026-11-02T00:00:00Z",
        closingIssuesReferences: [{ number: 400 }],
      });
      const newer = samplePullRequest({
        number: 401,
        headRefName: "issue-400",
        state: "OPEN",
        mergedAt: null,
        closingIssuesReferences: [{ number: 401 }],
      });
      writeGhStub(bin, [merged]);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "deleted-session", directory: worktree, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "d1", sessionId: "deleted-session", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ branch: "issue-400", prNumber: 400, prState: "MERGED" });

      rmSync(worktree, { recursive: true, force: true });
      writeGhStub(bin, [merged, newer]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "deleted-session",
        branch: "issue-400",
        prNumber: 400,
        prState: "MERGED",
        prMergedAt: "2026-11-02T00:00:00Z",
        issueNumbers: [400],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pins historical branch and PR when a checkout is reused on main", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-checkout-main-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository);
      writeGhStub(bin, [samplePullRequest({ number: 12, headRefName: "issue-331" })]);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "reused-checkout", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "r1", sessionId: "reused-checkout", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const initial = readAttemptRecords(telemetryRoot)[0];
      expect(initial).toMatchObject({ branch: "issue-331", prNumber: 12, prState: "OPEN" });

      execFileSync("git", ["-C", repository, "checkout", "--quiet", "main"]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        branch: "issue-331",
        headSha: initial.headSha,
        prNumber: 12,
        prState: "OPEN",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not reassign a main-branch session when a checkout is reused on another branch", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-checkout-other-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "main-checkout", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "o1", sessionId: "main-checkout", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const initial = readAttemptRecords(telemetryRoot)[0];
      expect(initial).toMatchObject({ branch: "main", prNumber: null, prState: null });

      execFileSync("git", ["-C", repository, "checkout", "--quiet", "-b", "issue-999"]);
      writeFileSync(join(repository, "other.txt"), "other\n");
      execFileSync("git", ["-C", repository, "add", "other.txt"]);
      execFileSync("git", ["-C", repository, "commit", "--quiet", "-m", "other"]);
      writeGhStub(bin, [samplePullRequest({ number: 999, headRefName: "issue-999" })]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        branch: "main",
        headSha: initial.headSha,
        prNumber: null,
        prState: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("leaves sessions unlinked without origin/HEAD when GitHub default-branch evidence is unavailable", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-no-default-evidence-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository);
      writeGhStub(bin, [samplePullRequest()], "OPEN", null);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "ambiguous-branch", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "a1", sessionId: "ambiguous-branch", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        repo: "sample-owner/example",
        branch: "issue-331",
        prNumber: null,
        prState: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses GitHub default-branch evidence when origin/HEAD is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-gh-default-branch-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, [samplePullRequest({ number: 12, headRefName: "main" })], "OPEN", "release");
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "github-default", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "g1", sessionId: "github-default", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        branch: "main",
        prNumber: 12,
        prState: "OPEN",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps an unlinked default-branch session unlinked after its directory is removed and the fallback is an unrelated checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-removed-unlinked-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      initForeignCheckout(home, "master");
      const unrelated = samplePullRequest({ number: 777, headRefName: "main", closingIssuesReferences: [{ number: 777 }] });
      writeGhStub(bin, [unrelated], "OPEN", null, { "sample-owner/example": "main", "unrelated-owner/foreign": "master" });
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "removed-unlinked", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "ru1", sessionId: "removed-unlinked", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ repo: "sample-owner/example", branch: "main", prNumber: null, prState: null });

      rmSync(repository, { recursive: true, force: true });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "removed-unlinked",
        repo: "sample-owner/example",
        branch: "main",
        prNumber: null,
        prState: null,
        issueNumbers: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps an unlinked default-branch session unlinked when its path is replaced by an unrelated repository", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-replaced-unlinked-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const foreign = join(root, "foreign");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      mkdirSync(foreign);
      initGitFixture(repository, "main");
      initForeignCheckout(foreign, "master");
      const unrelated = samplePullRequest({ number: 777, headRefName: "main", closingIssuesReferences: [{ number: 777 }] });
      writeGhStub(bin, [unrelated], "OPEN", null, { "sample-owner/example": "main", "unrelated-owner/foreign": "master" });
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "replaced-unlinked", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "rp1", sessionId: "replaced-unlinked", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ repo: "sample-owner/example", branch: "main", prNumber: null, prState: null });

      rmSync(repository, { recursive: true, force: true });
      execFileSync("git", ["-C", foreign, "worktree", "add", "--quiet", "-b", "foreign-feature", repository]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "replaced-unlinked",
        repo: "sample-owner/example",
        branch: "main",
        prNumber: null,
        prState: null,
        issueNumbers: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps an unlinked default-branch session unlinked when its path is replaced by a same-origin linked worktree", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-same-origin-replaced-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const replacementSource = join(root, "replacement-source");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      mkdirSync(replacementSource);
      initGitFixture(repository, "main");
      // A second clone of the same GitHub repository will later own a linked worktree at the session's path.
      initGitFixture(replacementSource, "main");
      const unrelated = samplePullRequest({ number: 777, headRefName: "main", closingIssuesReferences: [{ number: 777 }] });
      writeGhStub(bin, [unrelated], "OPEN", null, { "sample-owner/example": "main" });
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "same-origin-replaced", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "so1", sessionId: "same-origin-replaced", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      const initial = readAttemptRecords(telemetryRoot)[0];
      expect(initial).toMatchObject({ repo: "sample-owner/example", branch: "main", prNumber: null, prState: null });

      rmSync(repository, { recursive: true, force: true });
      execFileSync("git", ["-C", replacementSource, "worktree", "add", "--quiet", "-b", "replacement-feature", repository]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "same-origin-replaced",
        repo: "sample-owner/example",
        branch: "main",
        headSha: initial.headSha,
        linkedWorktree: false,
        prNumber: null,
        prState: null,
        issueNumbers: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("links a genuine linked-worktree session on a later sync when only its worktree status makes it eligible", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-linked-worktree-later-pr-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const worktree = join(root, "worktree");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      execFileSync("git", ["-C", repository, "worktree", "add", "--quiet", "-b", "issue-600", worktree]);
      // No origin/HEAD and no GitHub default branch: linked-worktree status is the only eligibility evidence.
      writeGhStub(bin, [], "OPEN", null);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "linked-later", directory: worktree, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "ll1", sessionId: "linked-later", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ branch: "issue-600", prNumber: null });

      writeGhStub(bin, [samplePullRequest({ number: 600, headRefName: "issue-600", closingIssuesReferences: [{ number: 600 }] })], "OPEN", null);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "linked-later",
        branch: "issue-600",
        linkedWorktree: true,
        prNumber: 600,
        prState: "OPEN",
        issueNumbers: [600],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("links a removed session's non-default branch from its own repository's GitHub default, not the fallback checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-removed-legit-link-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-500");
      // The unrelated fallback checkout's default branch equals the session branch,
      // so only the pinned repository's own GitHub evidence can make it eligible.
      initForeignCheckout(home, "issue-500");
      writeGhStub(bin, [], "OPEN", null, { "sample-owner/example": "main", "unrelated-owner/foreign": "issue-500" });
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "removed-legit", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "rl1", sessionId: "removed-legit", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ repo: "sample-owner/example", branch: "issue-500", prNumber: null });

      rmSync(repository, { recursive: true, force: true });
      writeGhStub(
        bin,
        [samplePullRequest({ number: 500, headRefName: "issue-500", closingIssuesReferences: [{ number: 500 }] })],
        "OPEN",
        null,
        { "sample-owner/example": "main", "unrelated-owner/foreign": "issue-500" },
      );
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({
        sessionId: "removed-legit",
        repo: "sample-owner/example",
        branch: "issue-500",
        prNumber: 500,
        prState: "OPEN",
        issueNumbers: [500],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("syncs Crush markers while a missing store is ignored and leaves Crush values unchanged with harness crush", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-missing-store-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "missing.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      const crushPath = join(bin, "crush");
      writeFileSync(
        crushPath,
        `#!/bin/sh
printf '%s\\n' '{"meta":{"cost":0.2,"prompt_tokens":1200,"completion_tokens":50,"total_tokens":1300,"success":true,"reasoning_effort":"low","skills":[{"name":"from-issue"}]},"messages":[{"role":"user","created":"2026-10-01T10:00:00Z"},{"role":"assistant","created":"2026-10-01T10:00:05Z","model":"model-a","provider":"provider-a","reasoning_effort":"low","parts":[{"type":"tool_call","name":"view"}]},{"role":"assistant","created":"2026-10-01T10:02:05Z","model":"model-a","provider":"provider-a","reasoning_effort":"low","parts":[{"type":"tool_call","name":"agent"}]}]}'
`,
      );
      chmodSync(crushPath, 0o755);
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath, {
        CRUSH_SESSION_ID: "crush-session-1",
        CRUSH_CWD: repository,
      });
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: environment });
      const output = execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: { ...environment }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(output).toContain("Synced 1 attempt(s)");
      const [record] = readAttemptRecords(telemetryRoot);
      expect(record).toMatchObject({
        sessionId: "crush-session-1",
        harness: "crush",
        harnessVersion: null,
        observedModel: { status: "known", value: "model-a" },
        observedProvider: { status: "known", value: "provider-a" },
        observedReasoningEffort: { status: "known", value: "low" },
        assistantMessages: 2,
        toolCalls: 2,
        subagentCalls: 1,
        wallSeconds: 125,
        contextPromptTokens: 1200,
        lastStepCompletionTokens: 50,
        contextTotalTokens: 1300,
        recordedCost: 0.2,
        successful: true,
        skills: ["from-issue"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("warns and preserves earlier OpenCode records when the store is unreadable or the schema changes", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-unreadable-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "kept-session", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "k1", sessionId: "kept-session", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });

      writeFileSync(storePath, "not a sqlite database");
      const corrupt = Bun.spawnSync(["bun", telemetryCli, "sync"], { cwd: repository, env: environment });
      const corruptStderr = new TextDecoder().decode(corrupt.stderr);
      expect(corrupt.exitCode).toBe(0);
      expect(corruptStderr).toMatch(/warning: .*OpenCode/i);
      expect(corruptStderr).toContain("OpenCode store");
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["kept-session"]);

      rmSync(storePath, { force: true });
      const changed = new Database(storePath, { create: true });
      changed.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text, directory text, version text, cost real, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer, time_created integer, time_updated integer)");
      changed.close();
      const schema = Bun.spawnSync(["bun", telemetryCli, "sync"], { cwd: repository, env: environment });
      const schemaStderr = new TextDecoder().decode(schema.stderr);
      expect(schema.exitCode).toBe(0);
      expect(schemaStderr).toMatch(/warning: .*OpenCode/i);
      expect(schemaStderr).toContain("model");
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["kept-session"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads stored records without harness as crush", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-legacy-record-"));
    const telemetryRoot = join(root, "telemetry");
    try {
      const legacy = attempt({ sessionId: "legacy-session" });
      delete (legacy as Record<string, unknown>).harness;
      mkdirSync(join(telemetryRoot, "sessions"), { recursive: true });
      writeFileSync(join(telemetryRoot, "attempts.jsonl"), `${JSON.stringify(legacy)}\n`);
      writeFileSync(join(telemetryRoot, "reviews.jsonl"), "");
      writeFileSync(
        join(telemetryRoot, "sessions", "legacy-session.json"),
        JSON.stringify({ version: 1, sessionId: "legacy-session", cwd: join(root, "missing"), projectDir: null, configuredModel: null, firstSeenAt: "2026-10-01T10:00:00Z", repo: null, branch: null, headSha: null }),
      );
      mkdirSync(join(root, "empty-bin"));
      writeFileSync(join(root, "empty-bin", "crush"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(root, "empty-bin", "crush"), 0o755);
      const environment = {
        ...process.env,
        HOME: root,
        TRACER_MODEL_TELEMETRY_ROOT: telemetryRoot,
        TRACER_REVIEWER_LOGINS: "",
        TRACER_OPENCODE_STORE: join(root, "missing.db"),
        PATH: `${join(root, "empty-bin")}:${process.env.PATH ?? ""}`,
      };
      const result = Bun.spawnSync(["bun", telemetryCli, "sync"], { cwd: root, env: environment });
      expect(result.exitCode).toBe(0);
      const records = readAttemptRecords(telemetryRoot);
      expect(records.map((record) => [record.sessionId, record.harness])).toEqual([["legacy-session", "crush"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("preserves earlier OpenCode records when the store disappears or a session is pruned", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-preserve-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      const sessions = [
        { id: "kept-opencode", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" } },
        { id: "pruned-opencode", directory: repository, model: { id: "model-b", providerID: "provider-b", variant: "high" } },
      ];
      const messages = sessions.map((session, index) => ({
        id: `p${index}`,
        sessionId: session.id,
        type: "assistant",
        seq: 1,
        timeCreated: BASE_TIME + index * 1000,
        data: { model: session.model },
      }));
      writeOpenCodeFixture(storePath, { sessions, messages });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["kept-opencode", "pruned-opencode"]);

      rmSync(storePath, { force: true });
      const missing = Bun.spawnSync(["bun", telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(new TextDecoder().decode(missing.stderr)).not.toContain("OpenCode");
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["kept-opencode", "pruned-opencode"]);

      writeOpenCodeFixture(storePath, { sessions: [sessions[0]], messages: [messages[0]] });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["kept-opencode", "pruned-opencode"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps Crush and OpenCode records separate when session IDs collide", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-collision-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, []);
      const crushPath = join(bin, "crush");
      writeFileSync(crushPath, `#!/bin/sh\nprintf '%s\\n' '{"messages":[{"role":"assistant","model":"crush-model"}]}'\n`);
      chmodSync(crushPath, 0o755);
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "shared-session", directory: repository, model: { id: "opencode-model", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "x1", sessionId: "shared-session", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "opencode-model", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath, {
        CRUSH_SESSION_ID: "shared-session",
        CRUSH_CWD: repository,
      });
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      const records = readAttemptRecords(telemetryRoot).sort((a, b) => a.harness.localeCompare(b.harness));
      expect(records.map((record) => [record.harness, record.sessionId, record.observedModel])).toEqual([
        ["crush", "shared-session", { status: "known", value: "crush-model" }],
        ["opencode", "shared-session", { status: "known", value: "opencode-model" }],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report shows harness, effort and unlinked session counts", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-report-"));
    try {
      const base = attempt();
      writeFileSync(
        join(root, "attempts.jsonl"),
        [
          JSON.stringify({ ...base, harness: "crush", observedReasoningEffort: { status: "known", value: "low" } }),
          JSON.stringify({ ...base, sessionId: "oc", harness: "opencode", observedReasoningEffort: { status: "known", value: "high" } }),
          JSON.stringify({ ...base, sessionId: "oc-unlinked", harness: "opencode", repo: null, prNumber: null, observedReasoningEffort: { status: "known", value: "low" } }),
        ].join("\n") + "\n",
      );
      writeFileSync(join(root, "reviews.jsonl"), "");
      const output = execFileSync("bun", [telemetryCli, "report", "--no-sync"], {
        encoding: "utf8",
        env: { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: root, TRACER_REVIEWER_LOGINS: "reviewer" },
      });
      expect(output).toContain("Sessions by harness:         crush=1, opencode=2");
      expect(output).toContain("Sessions without linked PR:  1");
      expect(output).toContain("Observed effort:             high=1, low=2");
      const jsonOutput = execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], {
        encoding: "utf8",
        env: { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: root, TRACER_REVIEWER_LOGINS: "reviewer" },
      });
      expect(JSON.parse(jsonOutput).sessions).toEqual({
        total: 3,
        withoutLinkedPr: 1,
        byHarness: { crush: 1, opencode: 2 },
        efforts: { high: 1, low: 2 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function writeCrushStub(bin: string, sessions: Record<string, unknown>): void {
  const cases = Object.entries(sessions)
    .map(([id, session]) => `  *"session show ${id} "*) printf '%s\\n' '${JSON.stringify(session)}' ;;\n`)
    .join("");
  const crushPath = join(bin, "crush");
  writeFileSync(crushPath, `#!/bin/sh\ncase "$* " in\n${cases}  *) exit 1 ;;\nesac\n`);
  chmodSync(crushPath, 0o755);
}

function readJsonlRecords(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
}

function verdictBody(options: { verdict?: string; headSha: string; round: number; reviewerLine?: string | null; prose?: string }): string {
  const verdict = options.verdict ?? "needs-fix";
  const lines = [
    `## review-gate: ${verdict}`,
    `head-sha: ${options.headSha}`,
    `review-round: ${options.round}`,
    "reviewed-files: 1",
    `blocking-set: ${verdict === "needs-fix" ? "src/a.ts" : ""}`,
    verdict === "needs-fix"
      ? "next-action: from-pr-review https://github.com/sample-owner/example/pull/12"
      : `next-action: gh pr merge 12 --squash --match-head-commit ${options.headSha}`,
  ];
  if (options.reviewerLine) lines.push("", options.reviewerLine);
  if (verdict === "needs-fix") {
    lines.push("", "### Spec", `- [medium] [fix-now] \`src/a.ts\` (review finding) — ${options.prose ?? "Review prose."}`);
  }
  return lines.join("\n");
}

function reviewerSession(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attempt({
    sessionId: "reviewer-1",
    role: "reviewer",
    headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    firstSeenAt: "2026-10-01T10:04:00Z",
    firstAt: "2026-10-01T10:04:00Z",
    lastAt: "2026-10-01T10:05:30Z",
    wallSeconds: 90,
    recordedCost: 0.3,
    observedModel: { status: "known", value: "model-b" },
    observedProvider: { status: "known", value: "provider-b" },
    observedReasoningEffort: { status: "known", value: "high" },
    ...overrides,
  });
}

describe("reviewer sessions", () => {
  test("a reviewer session on another model after a needs-fix verdict reports no repair and no escalation", () => {
    const root = mkdtempSync(join(tmpdir(), "reviewer-session-sync-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [samplePullRequest({
        headRefOid: head,
        comments: [
          { author: { login: "reviewer" }, createdAt: "2026-11-01T10:05:00Z", body: verdictBody({ headSha: head, round: 0, prose: "sentinel-review-prose" }) },
          { author: { login: "reviewer" }, createdAt: "2026-11-01T10:11:00Z", body: verdictBody({ headSha: head, round: 1, reviewerLine: "reviewer: Provider B | model-b | high | Crush" }) },
        ],
      })]);
      writeCrushStub(bin, {
        "session-impl": {
          meta: { cost: 0.1, prompt_tokens: 900, completion_tokens: 100 },
          messages: [
            { role: "user", created: "2026-11-01T10:00:00Z", text: "sentinel-prompt" },
            { role: "assistant", created: "2026-11-01T10:02:00Z", model: "model-a", provider: "provider-a", parts: [{ type: "tool_call", name: "bash", payload: "sentinel-command" }] },
          ],
        },
        "session-rev": {
          meta: { cost: 0.3, prompt_tokens: 500, completion_tokens: 50, reasoning_effort: "high" },
          messages: [
            { role: "user", created: "2026-11-01T10:10:00Z", text: "sentinel-review-prompt" },
            { role: "assistant", created: "2026-11-01T10:11:30Z", model: "model-b", provider: "provider-b", text: "sentinel-review-message" },
          ],
        },
      });
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer", CRUSH_CWD: repository };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "session-impl" } });
      execFileSync("bun", [telemetryCli, "mark", "--role", "reviewer"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "session-rev" } });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });

      const attempts = readAttemptRecords(telemetryRoot);
      expect(attempts.map((record) => record.sessionId)).toEqual(["session-impl"]);
      expect(attempts[0]).not.toHaveProperty("role");
      const reviewSessions = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(reviewSessions).toHaveLength(1);
      expect(reviewSessions[0]).toMatchObject({
        sessionId: "session-rev",
        role: "reviewer",
        harness: "crush",
        prNumber: 12,
        headSha: head,
        recordedCost: 0.3,
        cumulativeInputTokens: null,
        cumulativeOutputTokens: null,
        cumulativeReasoningTokens: null,
        cumulativeCacheReadTokens: null,
      });

      const report = JSON.parse(execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], { encoding: "utf8", env: environment }));
      expect(report.lifecycles).toHaveLength(1);
      expect(report.lifecycles[0]).toMatchObject({ repairAttempts: 0, escalated: false, totalRecordedCost: 0.1, reviewRounds: 2 });
      expect(report.lifecycles[0].attempts.map((record: { sessionId: string }) => record.sessionId)).toEqual(["session-impl"]);
      expect(report.reviewsByReviewer).toEqual([
        { provider: "Provider B", model: "model-b", effort: "high", reviews: 1, verdicts: { "needs-fix": 1 }, linkedSessions: 1, recordedCost: 0.3, costKnownReviews: 1, wallSeconds: 90 },
        { provider: "unknown", model: "unknown", effort: "unknown", reviews: 1, verdicts: { "needs-fix": 1 }, linkedSessions: 0, recordedCost: null, costKnownReviews: 0, wallSeconds: null },
      ]);
      const text = execFileSync("bun", [telemetryCli, "report", "--no-sync"], { encoding: "utf8", env: environment });
      expect(text).toContain("Repair attempts:             0");
      expect(text).toContain("Escalated lifecycles:        0");
      expect(text).toContain("Reviews by reviewer");
      expect(text).toContain("Provider B / model-b / high");

      for (const file of recursiveFiles(telemetryRoot)) {
        const persisted = readFileSync(file, "utf8");
        for (const secret of ["sentinel-prompt", "sentinel-command", "sentinel-review-prompt", "sentinel-review-message", "sentinel-review-prose"]) {
          expect(persisted).not.toContain(secret);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("buildTaskLifecycle leaves reviewer sessions out of phases and costs", () => {
    const lifecycle = buildTaskLifecycle([
      attempt(),
      reviewerSession({ firstSeenAt: "2026-10-01T10:10:00Z", firstAt: "2026-10-01T10:10:00Z", lastAt: "2026-10-01T10:12:00Z" }),
    ], [review()])[0];
    expect(lifecycle.attempts.map((record) => record.sessionId)).toEqual(["s"]);
    expect(lifecycle.repairAttempts).toBe(0);
    expect(lifecycle.escalated).toBe(false);
    expect(lifecycle.totalRecordedCost).toBe(0.1);
    expect(lifecycle.wallSeconds).toBe(120);
  });

  test("a reviewer line reports four values and anything else reports unknown", () => {
    const unknown = { provider: "unknown", model: "unknown", effort: "unknown", surface: "unknown" };
    const head = "1111111111111111111111111111111111111111";
    expect(parseReviewerLine(verdictBody({ headSha: head, round: 0, reviewerLine: "reviewer: Anthropic | Claude Opus 5.5 | unknown | Duet" })))
      .toEqual({ provider: "Anthropic", model: "Claude Opus 5.5", effort: "unknown", surface: "Duet" });
    expect(parseReviewerLine(verdictBody({ headSha: head, round: 0, reviewerLine: "reviewer:   OpenAI |gpt-x|  high  | Codex CLI  " })))
      .toEqual({ provider: "OpenAI", model: "gpt-x", effort: "high", surface: "Codex CLI" });
    expect(parseReviewerLine(verdictBody({ headSha: head, round: 0 }))).toEqual(unknown);
    for (const malformed of [
      "reviewer: Anthropic | Claude Opus 5.5 | Duet",
      "reviewer: Anthropic | Claude Opus 5.5 | high | Duet | extra",
      "reviewer: Anthropic |  | high | Duet",
      "reviewer:",
    ]) {
      expect(parseReviewerLine(verdictBody({ headSha: head, round: 0, reviewerLine: malformed }))).toEqual(unknown);
    }
    const twoLines = verdictBody({ headSha: head, round: 0, reviewerLine: "reviewer: A | m | high | Duet\nreviewer: B | n | low | Crush" });
    expect(parseReviewerLine(twoLines)).toEqual(unknown);
    const onlyInFindings = `${verdictBody({ headSha: head, round: 0 })}\nreviewer: A | m | high | Duet`;
    expect(parseReviewerLine(onlyInFindings)).toEqual(unknown);

    const [event] = reviewEvents("sample-owner/example", 12, [
      { author: { login: "review-bot" }, createdAt: "2026-10-01T10:05:00Z", body: verdictBody({ headSha: head, round: 0, reviewerLine: "reviewer: Anthropic | Claude Opus 5.5 | unknown | Duet" }) },
    ], new Set(["review-bot"]));
    expect(event.reviewer).toEqual({ provider: "Anthropic", model: "Claude Opus 5.5", effort: "unknown", surface: "Duet" });
    const [withoutLine] = reviewEvents("sample-owner/example", 12, [
      { author: { login: "review-bot" }, createdAt: "2026-10-01T10:05:00Z", body: gateBody },
    ], new Set(["review-bot"]));
    expect(withoutLine.reviewer).toEqual(unknown);
  });

  test("joins a verdict to a reviewer session only when exactly one match exists", () => {
    const verdict = review({ headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", commentedAt: "2026-10-01T10:05:00Z" });
    const linked = joinReviewSessions([verdict], [reviewerSession()]);
    expect(linked).toHaveLength(1);
    expect(linked[0].session?.sessionId).toBe("reviewer-1");

    const twoSessions = joinReviewSessions([verdict], [reviewerSession(), reviewerSession({ sessionId: "reviewer-2" })]);
    expect(twoSessions[0].session).toBeNull();

    const twoVerdicts = joinReviewSessions([verdict, { ...verdict, reviewRound: 1, commentedAt: "2026-10-01T10:05:20Z" }], [reviewerSession()]);
    expect(twoVerdicts.map((entry) => entry.session)).toEqual([null, null]);

    expect(joinReviewSessions([verdict], [reviewerSession({ headSha: "cccccccccccccccccccccccccccccccccccccccc" })])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [reviewerSession({ prNumber: 13 })])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [reviewerSession({ repo: "sample-owner/other" })])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [reviewerSession({ firstSeenAt: "2026-10-01T10:20:00Z", firstAt: "2026-10-01T10:20:00Z", lastAt: "2026-10-01T10:21:00Z" })])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [reviewerSession({ firstAt: "2026-10-01T08:00:00Z", firstSeenAt: "2026-10-01T08:00:00Z", lastAt: "2026-10-01T08:05:00Z" })])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [attempt({ headSha: verdict.headSha, firstAt: "2026-10-01T10:04:00Z" })])[0].session).toBeNull();

    const rows = summarizeReviewsByReviewer([verdict], [reviewerSession()]);
    expect(rows).toEqual([
      { provider: "provider-b", model: "model-b", effort: "high", reviews: 1, verdicts: { "needs-fix": 1 }, linkedSessions: 1, recordedCost: 0.3, costKnownReviews: 1, wallSeconds: 90 },
    ]);
  });

  test("sums Codex totals over every turn.completed and keeps no message or command text", () => {
    const log = [
      { type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "sentinel-codex-message" } },
      { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "bash -lc 'cat sentinel-codex-command'", aggregated_output: "sentinel-codex-output", exit_code: 0, status: "completed" } },
      { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10 } },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "item_2", type: "reasoning", text: "sentinel-codex-reasoning" } },
      { type: "turn.completed", usage: { input_tokens: 2000, cached_input_tokens: 300, output_tokens: 70, reasoning_output_tokens: 20 } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n";
    const summary = summarizeCodexLog(log);
    expect(summary).toEqual({
      threadId: "0199a213-81c0-7800-8aa1-bbab2a035a53",
      turns: 2,
      cumulativeInputTokens: 3000,
      cumulativeCacheReadTokens: 500,
      cumulativeCacheWriteTokens: null,
      cumulativeOutputTokens: 120,
      cumulativeReasoningTokens: 30,
    });
    for (const secret of ["sentinel-codex-message", "sentinel-codex-command", "sentinel-codex-output", "sentinel-codex-reasoning"]) {
      expect(JSON.stringify(summary)).not.toContain(secret);
    }
    const missingField = summarizeCodexLog(log.replace('"reasoning_output_tokens":20', '"reasoning_output_tokens":"20"'));
    expect(missingField).toMatchObject({ cumulativeInputTokens: 3000, cumulativeReasoningTokens: null });
    const truncated = summarizeCodexLog(`${log}{"type":"turn.compl`);
    expect(truncated).toMatchObject({ turns: 2, cumulativeInputTokens: null, cumulativeOutputTokens: null, cumulativeCacheReadTokens: null, cumulativeReasoningTokens: null });
    expect(summarizeCodexLog("")).toMatchObject({ threadId: null, turns: 0, cumulativeInputTokens: null });
  });

  test("records a marked Codex reviewer from its saved log and joins it to its verdict", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-reviewer-sync-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    const logPath = join(root, "codex-review.jsonl");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [samplePullRequest({
        headRefOid: head,
        comments: [{ author: { login: "reviewer" }, createdAt: "2026-11-01T10:15:00Z", body: verdictBody({ verdict: "merge-candidate", headSha: head, round: 0 }) }],
      })]);
      writeCrushStub(bin, {});
      writeFileSync(logPath, [
        { type: "thread.started", thread_id: "codex-thread-1" },
        { type: "item.completed", item: { type: "agent_message", text: "sentinel-codex-message" } },
        { type: "item.completed", item: { type: "command_execution", command: "sentinel-codex-command" } },
        { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 } },
        { type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 6, output_tokens: 5, reasoning_output_tokens: 2 } },
      ].map((event) => JSON.stringify(event)).join("\n") + "\n");
      const finished = new Date("2026-11-01T10:20:00Z");
      utimesSync(logPath, finished, finished);
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--provider", "OpenAI", "--model", "gpt-x", "--effort", "high", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });

      expect(readAttemptRecords(telemetryRoot)).toEqual([]);
      const [record] = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(record).toMatchObject({
        sessionId: "codex-thread-1",
        harness: "codex",
        role: "reviewer",
        repo: "sample-owner/example",
        prNumber: 12,
        headSha: head,
        configuredModel: "gpt-x",
        configuredProvider: "OpenAI",
        configuredEffort: "high",
        firstAt: "2026-11-01T10:10:00.000Z",
        lastAt: "2026-11-01T10:20:00.000Z",
        wallSeconds: 600,
        recordedCost: null,
        cumulativeInputTokens: 30,
        cumulativeCacheReadTokens: 10,
        cumulativeCacheWriteTokens: null,
        cumulativeOutputTokens: 8,
        cumulativeReasoningTokens: 3,
      });
      const report = JSON.parse(execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], { encoding: "utf8", env: environment }));
      expect(report.reviewsByReviewer).toEqual([
        { provider: "OpenAI", model: "gpt-x", effort: "high", reviews: 1, verdicts: { "merge-candidate": 1 }, linkedSessions: 1, recordedCost: null, costKnownReviews: 0, wallSeconds: 600 },
      ]);
      expect(report.reviewSessions).toHaveLength(1);
      for (const file of recursiveFiles(telemetryRoot)) {
        const persisted = readFileSync(file, "utf8");
        for (const secret of ["sentinel-codex-message", "sentinel-codex-command"]) expect(persisted).not.toContain(secret);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode session marked as a reviewer, and its subagents, leave the attempts ledger", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-reviewer-sync-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [samplePullRequest({ headRefOid: head })]);
      const model = { id: "model-b", providerID: "provider-b", variant: "high" };
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "oc-impl", directory: repository, model: { id: "model-a", providerID: "provider-a", variant: "low" }, cost: 0.1 },
          { id: "oc-review", directory: repository, model, cost: 0.4, tokens: { input: 700, output: 70, reasoning: 7, cacheRead: 300, cacheWrite: 30 }, timeCreated: BASE_TIME + 600_000 },
          { id: "oc-review-child", parentId: "oc-review", directory: repository, model, cost: 0.2, timeCreated: BASE_TIME + 610_000 },
        ],
        messages: [
          { id: "m1", sessionId: "oc-impl", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } },
          { id: "m2", sessionId: "oc-review", type: "assistant", seq: 1, timeCreated: BASE_TIME + 600_000, data: { model } },
          { id: "m3", sessionId: "oc-review-child", type: "assistant", seq: 1, timeCreated: BASE_TIME + 610_000, data: { model } },
        ],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-review", "--role", "reviewer"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["oc-impl"]);
      const reviewSessions = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(reviewSessions.map((record) => [record.sessionId, record.role])).toEqual([["oc-review", "reviewer"], ["oc-review-child", "reviewer"]]);
      expect(reviewSessions[0]).toMatchObject({ cumulativeInputTokens: 700, cumulativeOutputTokens: 70, cumulativeReasoningTokens: 7, cumulativeCacheReadTokens: 300, recordedCost: 0.4 });

      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot).map((record) => record.sessionId)).toEqual(["oc-impl"]);
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mark writes the role only when one is set and refuses an unknown role", () => {
    const root = mkdtempSync(join(tmpdir(), "reviewer-mark-"));
    const repository = join(root, "repository");
    try {
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const environment = { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: root, TRACER_REVIEWER_LOGINS: "", CRUSH_CWD: repository };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "plain" } });
      expect(JSON.parse(readFileSync(join(root, "sessions", "plain.json"), "utf8"))).not.toHaveProperty("role");
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "from-env", TRACER_SESSION_ROLE: "reviewer" } });
      expect(JSON.parse(readFileSync(join(root, "sessions", "from-env.json"), "utf8")).role).toBe("reviewer");
      const refused = Bun.spawnSync(["bun", telemetryCli, "mark", "--role", "judge"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "bad-role" } });
      expect(refused.exitCode).toBe(0);
      expect(refused.stderr.toString()).toContain("role");
      expect(existsSync(join(root, "sessions", "bad-role.json"))).toBe(false);
      const codexWithoutRole = Bun.spawnSync(["bun", telemetryCli, "mark", "--harness", "codex", "--codex-log", join(root, "log.jsonl")], { cwd: repository, env: environment });
      expect(codexWithoutRole.exitCode).toBe(0);
      expect(existsSync(join(root, "sessions", "codex"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("current implementer report fixtures produce the same report as before reviewer sessions", () => {
    const fixture = join(import.meta.dir, "fixtures", "implementer-report");
    const environment = { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: fixture, TRACER_REVIEWER_LOGINS: "reviewer" };
    const text = execFileSync("bun", [telemetryCli, "report", "--no-sync"], { encoding: "utf8", env: environment });
    expect(text).toBe(readFileSync(join(fixture, "expected-report.txt"), "utf8"));
    const report = JSON.parse(execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], { encoding: "utf8", env: environment }));
    const expected = JSON.parse(readFileSync(join(fixture, "expected-report.json"), "utf8"));
    const withoutReviewer = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, inner) => (key === "reviewer" ? undefined : inner)));
    expect(withoutReviewer(report.lifecycles)).toEqual(expected.lifecycles);
    expect(report.unsuccessfulSessions).toEqual(expected.unsuccessfulSessions);
    expect(report.sessions).toEqual(expected.sessions);
    expect(report.reviewSessions).toEqual([]);
  });
});

describe("default-branch pull request linking", () => {
  test("a default-branch session first seen in a removed linked worktree links only a PR with its exact head", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-default-branch-worktree-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const worktree = join(root, "worktree");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      execFileSync("git", ["-C", repository, "checkout", "--quiet", "-b", "parking"]);
      execFileSync("git", ["-C", repository, "worktree", "add", "--quiet", worktree, "main"]);
      const head = execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [], "OPEN", null, { "sample-owner/example": "main" });
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "default-worktree", directory: worktree, model: { id: "model-a", providerID: "provider-a", variant: "low" } }],
        messages: [{ id: "dw1", sessionId: "default-worktree", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model: { id: "model-a", providerID: "provider-a", variant: "low" } } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ branch: "main", headSha: head, linkedWorktree: true, prNumber: null });

      rmSync(worktree, { recursive: true, force: true });
      writeGhStub(bin, [samplePullRequest({ number: 777, headRefName: "main", headRefOid: "dddddddddddddddddddddddddddddddddddddddd" })], "OPEN", null, { "sample-owner/example": "main" });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ sessionId: "default-worktree", prNumber: null, prState: null });

      writeGhStub(bin, [
        samplePullRequest({ number: 777, headRefName: "main", headRefOid: "dddddddddddddddddddddddddddddddddddddddd" }),
        samplePullRequest({ number: 778, headRefName: "main", headRefOid: head, state: "MERGED", mergedAt: "2026-11-02T10:00:00Z" }),
      ], "OPEN", null, { "sample-owner/example": "main" });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ prNumber: 778, prState: "MERGED" });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ prNumber: 778, prState: "MERGED" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Crush session on the default branch does not take the newest same-name PR with another head", () => {
    const root = mkdtempSync(join(tmpdir(), "crush-default-branch-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "main");
      writeGhStub(bin, [samplePullRequest({ number: 777, headRefName: "main", headRefOid: "dddddddddddddddddddddddddddddddddddddddd" })], "OPEN", null, { "sample-owner/example": "main" });
      writeCrushStub(bin, { "crush-main": { messages: [{ role: "assistant", created: "2026-11-01T10:00:00Z", model: "model-a" }] } });
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), CRUSH_CWD: repository };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "crush-main" } });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ sessionId: "crush-main", branch: "main", prNumber: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("reviewer sessions: break-it cases", () => {
  function codexLog(path: string, threadId: string, tokens: number, finishedAt: string): void {
    writeFileSync(path, [
      { type: "thread.started", thread_id: threadId },
      { type: "turn.started" },
      { type: "turn.completed", usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: tokens, reasoning_output_tokens: 0 } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    const finished = new Date(finishedAt);
    utimesSync(path, finished, finished);
  }

  test("a Codex log path reused for a second review keeps both reviews apart", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-reuse-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    const logPath = join(root, "codex-review.jsonl");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const headOne = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [samplePullRequest({ headRefOid: headOne })]);
      writeCrushStub(bin, {});
      const environment = openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db"));
      codexLog(logPath, "thread-first", 10, "2026-11-01T10:20:00Z");
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "terra", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });

      writeFileSync(join(repository, "second.txt"), "second\n");
      execFileSync("git", ["-C", repository, "add", "second.txt"]);
      execFileSync("git", ["-C", repository, "commit", "--quiet", "-m", "second"]);
      const headTwo = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeGhStub(bin, [samplePullRequest({ headRefOid: headTwo })]);
      codexLog(logPath, "thread-second", 99, "2026-11-02T09:20:00Z");
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "sol", "--started-at", "2026-11-02T09:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });

      const records = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(records.map((record) => [record.sessionId, record.headSha, record.configuredModel, record.cumulativeInputTokens, record.wallSeconds])).toEqual([
        ["thread-first", headOne, "terra", 10, 600],
        ["thread-second", headTwo, "sol", 99, 600],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mark --harness codex warns and writes nothing for a log with no thread ID", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-no-thread-"));
    const telemetryRoot = join(root, "telemetry");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeFileSync(logPath, `${JSON.stringify({ type: "turn.started" })}\n`);
      const environment = { ...process.env, TRACER_MODEL_TELEMETRY_ROOT: telemetryRoot };
      for (const log of [logPath, join(root, "missing.jsonl")]) {
        const result = Bun.spawnSync(["bun", telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", log, "--cwd", root], { env: environment });
        expect(result.exitCode).toBe(0);
        expect(result.stderr.toString()).toContain("thread");
      }
      expect(existsSync(join(telemetryRoot, "sessions", "codex"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an implementer on a detached HEAD still links to the PR that contains its commit", () => {
    const root = mkdtempSync(join(tmpdir(), "detached-implementer-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      execFileSync("git", ["-C", repository, "checkout", "--quiet", "--detach", head]);
      writeGhStub(bin, [samplePullRequest({ number: 12, headRefOid: "c".repeat(40) })], "OPEN", "main", {}, 12);
      writeCrushStub(bin, {
        "detached-impl": { meta: { cost: 0.1 }, messages: [{ role: "assistant", created: "2026-11-01T10:05:00Z", model: "model-a", provider: "provider-a" }] },
      });
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), CRUSH_CWD: repository };
      execFileSync("bun", [telemetryCli, "mark"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "detached-impl" } });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ sessionId: "detached-impl", prNumber: 12 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode session marked as a reviewer after it linked as an implementer drops a PR found only by its branch name", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-late-reviewer-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    const storePath = join(root, "opencode.db");
    const telemetryRoot = join(root, "telemetry");
    try {
      mkdirSync(home);
      mkdirSync(bin);
      mkdirSync(repository);
      initGitFixture(repository, "issue-331");
      writeGhStub(bin, [samplePullRequest({ headRefOid: "d".repeat(40) })]);
      const model = { id: "model-a", providerID: "provider-a", variant: "low" };
      writeOpenCodeFixture(storePath, {
        sessions: [{ id: "late", directory: repository, model }],
        messages: [{ id: "l1", sessionId: "late", type: "assistant", seq: 1, timeCreated: BASE_TIME, data: { model } }],
      });
      const environment = openCodeEnvironment(telemetryRoot, bin, home, storePath);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ sessionId: "late", prNumber: 12 });

      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "late", "--role", "reviewer"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)).toEqual([]);
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "late", role: "reviewer", prNumber: null, prState: null, issueNumbers: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("summarizeCodexLog leaves totals unknown for an unfinished or failed turn and reads past a byte-order mark", () => {
    const started = JSON.stringify({ type: "thread.started", thread_id: "t1" });
    const completed = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 } });
    const turnStarted = JSON.stringify({ type: "turn.started" });
    const unfinished = summarizeCodexLog([started, turnStarted, completed, turnStarted].join("\n"));
    expect(unfinished).toMatchObject({ threadId: "t1", cumulativeInputTokens: null, cumulativeOutputTokens: null });
    const failed = summarizeCodexLog([started, turnStarted, completed, turnStarted, JSON.stringify({ type: "turn.failed", error: { message: "sentinel" } })].join("\n"));
    expect(failed).toMatchObject({ cumulativeInputTokens: null, cumulativeOutputTokens: null });
    const withMark = summarizeCodexLog(`\uFEFF${[started, turnStarted, completed].join("\n")}`);
    expect(withMark).toMatchObject({ threadId: "t1", turns: 1, cumulativeInputTokens: 100, cumulativeOutputTokens: 10 });
  });
});

describe("reviewer sessions: the PR head moved before the first sync", () => {
  const movedHead = "e".repeat(40);

  function codexLog(path: string, threadId: string): void {
    writeFileSync(path, [
      { type: "thread.started", thread_id: threadId },
      { type: "turn.started" },
      { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    const finished = new Date("2026-11-01T10:20:00Z");
    utimesSync(path, finished, finished);
  }

  function setup(prefix: string): { root: string; home: string; bin: string; repository: string; telemetryRoot: string; head: string } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    mkdirSync(home);
    mkdirSync(bin);
    mkdirSync(repository);
    initGitFixture(repository, "issue-331");
    const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return { root, home, bin, repository, telemetryRoot: join(root, "telemetry"), head };
  }

  // The PR's head has moved on past the reviewed commit, and it carries both the
  // needs-fix verdict on the reviewed commit and a later verdict on the new head.
  function movedPullRequest(head: string, number = 12): Record<string, unknown> {
    return samplePullRequest({
      number,
      headRefOid: movedHead,
      comments: [
        { author: { login: "reviewer" }, createdAt: "2026-11-01T10:15:00Z", body: verdictBody({ verdict: "needs-fix", headSha: head, round: 0 }) },
        { author: { login: "reviewer" }, createdAt: "2026-11-02T10:15:00Z", body: verdictBody({ verdict: "merge-candidate", headSha: movedHead, round: 1 }) },
      ],
    });
  }

  test("a Codex reviewer links to the PR that contains the reviewed commit and joins only that commit's verdict", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-moved-head-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeGhStub(bin, [movedPullRequest(head)], "OPEN", "main", {}, [{ number: 12, headSha: movedHead }]);
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-moved");
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--provider", "OpenAI", "--model", "gpt-x", "--effort", "high", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });

      const [record] = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(record).toMatchObject({ sessionId: "codex-moved", prNumber: 12, headSha: head });
      const report = JSON.parse(execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], { encoding: "utf8", env: environment }));
      const linked = report.reviewsByReviewer.find((row: { model: string }) => row.model === "gpt-x");
      expect(linked).toMatchObject({ provider: "OpenAI", effort: "high", reviews: 1, verdicts: { "needs-fix": 1 }, linkedSessions: 1 });
      const unlinked = report.reviewsByReviewer.find((row: { model: string }) => row.model === "unknown");
      expect(unlinked).toMatchObject({ reviews: 1, verdicts: { "merge-candidate": 1 }, linkedSessions: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Crush reviewer links to the PR that contains the reviewed commit after the head moved", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("crush-moved-head-");
    try {
      writeGhStub(bin, [movedPullRequest(head)], "OPEN", "main", {}, [{ number: 12, headSha: movedHead }]);
      writeCrushStub(bin, {
        "crush-rev": { meta: { cost: 0.2 }, messages: [{ role: "assistant", created: "2026-11-01T10:12:00Z", model: "model-b", provider: "provider-b" }] },
      });
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), CRUSH_CWD: repository, TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--role", "reviewer"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "crush-rev" } });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "crush-rev", prNumber: 12, headSha: head });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a reviewed commit that two PRs contain, neither at that head, stays unlinked", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-two-prs-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeGhStub(
        bin,
        [movedPullRequest(head, 12), movedPullRequest(head, 13)],
        "OPEN",
        "main",
        {},
        [{ number: 12, headSha: movedHead }, { number: 13, headSha: "f".repeat(40) }],
      );
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-ambiguous");
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "codex-ambiguous", prNumber: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("of two PRs that contain the reviewed commit, the one whose head is that commit is linked", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-stacked-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      // Detached, so the branch lookup finds nothing and only the commit lookup decides.
      execFileSync("git", ["-C", repository, "checkout", "--quiet", "--detach", head]);
      writeGhStub(
        bin,
        [samplePullRequest({ number: 12, headRefName: "other-branch", headRefOid: head }), movedPullRequest(head, 13)],
        "OPEN",
        "main",
        {},
        [{ number: 13, headSha: movedHead }, { number: 12, headSha: head }],
      );
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-stacked");
      const environment = openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db"));
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "codex-stacked", prNumber: 12 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unlinked reviewer session from an earlier sync links once the PR is found", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-relink-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeGhStub(bin, [movedPullRequest(head)], "OPEN", "main", {}, null);
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-relink");
      const environment = openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db"));
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ prNumber: null });

      writeGhStub(bin, [movedPullRequest(head)], "OPEN", "main", {}, [{ number: 12, headSha: movedHead }]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "codex-relink", prNumber: 12 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Review Gate verdict on 2f8edf2 (PR #337): the reviewed commit is kept from
// marking, the branch lookup must not pick one of several exact-head PRs, and
// OpenCode subagent sessions never own a verdict.
describe("reviewer sessions: reviewed commit, exact-head ambiguity and subagent ownership", () => {
  const laterHead = "e".repeat(40);

  function setup(prefix: string): { root: string; home: string; bin: string; repository: string; storePath: string; telemetryRoot: string; head: string } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const home = join(root, "home");
    const bin = join(root, "bin");
    const repository = join(root, "repository");
    mkdirSync(home);
    mkdirSync(bin);
    mkdirSync(repository);
    initGitFixture(repository, "issue-331");
    const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return { root, home, bin, repository, storePath: join(root, "opencode.db"), telemetryRoot: join(root, "telemetry"), head };
  }

  function advance(repository: string): string {
    writeFileSync(join(repository, "LATER.md"), "later\n");
    execFileSync("git", ["-C", repository, "add", "LATER.md"]);
    execFileSync("git", ["-C", repository, "commit", "--quiet", "-m", "later"]);
    return execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  }

  function codexLog(path: string, threadId: string): void {
    writeFileSync(path, [
      { type: "thread.started", thread_id: threadId },
      { type: "turn.started" },
      { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    const finished = new Date("2026-11-01T10:20:00Z");
    utimesSync(path, finished, finished);
  }

  // The PR's head is the later commit; its one verdict is on the reviewed commit.
  function pullRequestWithVerdict(reviewed: string, headRefOid: string, number = 12): Record<string, unknown> {
    return samplePullRequest({
      number,
      headRefOid,
      comments: [{ author: { login: "reviewer" }, createdAt: "2026-11-01T10:15:00Z", body: verdictBody({ headSha: reviewed, round: 0 }) }],
    });
  }

  function reviewerStore(storePath: string, directory: string, sessions: Array<{ id: string; parentId?: string | null; cost: number; at: number }>): void {
    const model = { id: "model-b", providerID: "provider-b", variant: "high" };
    writeOpenCodeFixture(storePath, {
      sessions: sessions.map((session) => ({ id: session.id, parentId: session.parentId ?? null, directory, model, cost: session.cost, timeCreated: session.at })),
      messages: sessions.map((session, index) => ({ id: `rm${index}`, sessionId: session.id, type: "assistant", seq: 1, timeCreated: session.at, data: { model } })),
    });
  }

  function report(environment: NodeJS.ProcessEnv): Record<string, any> {
    return JSON.parse(execFileSync("bun", [telemetryCli, "report", "--no-sync", "--json"], { encoding: "utf8", env: environment }));
  }

  test("an OpenCode reviewer keeps the commit it was marked at when the checkout moves on before the first sync", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-reviewed-commit-");
    try {
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-rev", "--role", "reviewer"], { cwd: repository, env: environment });
      const later = advance(repository);
      writeGhStub(bin, [pullRequestWithVerdict(head, later)], "OPEN", "main", {}, [{ number: 12, headSha: later }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, repository, [{ id: "oc-rev", cost: 0.4, at: BASE_TIME + 600_000 }]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });

      const [record] = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(record).toMatchObject({ sessionId: "oc-rev", role: "reviewer", headSha: head, prNumber: 12 });
      const [row] = report(environment).reviewsByReviewer;
      expect(row).toMatchObject({ reviews: 1, linkedSessions: 1, recordedCost: 0.4 });

      // A repeat sync keeps the reviewed commit.
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ headSha: head, prNumber: 12 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode reviewer subagent takes the reviewed commit from the marked parent", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-reviewed-child-");
    try {
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-rev", "--role", "reviewer", "--cwd", repository], { cwd: root, env: environment });
      const later = advance(repository);
      writeGhStub(bin, [pullRequestWithVerdict(head, later)], "OPEN", "main", {}, [{ number: 12, headSha: later }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, repository, [
        { id: "oc-rev", cost: 0.4, at: BASE_TIME + 600_000 },
        { id: "oc-rev-child", parentId: "oc-rev", cost: 0.1, at: BASE_TIME + 610_000 },
      ]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      const records = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(records.map((record) => [record.sessionId, record.headSha])).toEqual([["oc-rev", head], ["oc-rev-child", head]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode reviewer whose reviewed commit was not established at marking stays unlinked", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-reviewed-unknown-");
    const elsewhere = join(root, "elsewhere");
    try {
      mkdirSync(elsewhere);
      initForeignCheckout(elsewhere);
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      // Marked outside any checkout, and marked from another repository's checkout.
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-nogit", "--role", "reviewer"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-foreign", "--role", "reviewer"], { cwd: elsewhere, env: environment });
      const later = advance(repository);
      writeGhStub(bin, [pullRequestWithVerdict(head, later), pullRequestWithVerdict(later, later, 13)], "OPEN", "main", {}, [{ number: 12, headSha: later }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, repository, [
        { id: "oc-nogit", cost: 0.4, at: BASE_TIME + 600_000 },
        { id: "oc-foreign", cost: 0.3, at: BASE_TIME + 620_000 },
      ]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      const records = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(records.map((record) => [record.sessionId, record.headSha, record.prNumber])).toEqual([["oc-nogit", null, null], ["oc-foreign", null, null]]);
      expect(records.every((record) => record.headSha !== later)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode reviewer marked from a subdirectory keeps its commit, and a look-alike sibling path does not count", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-reviewed-subdir-");
    const sibling = `${repository}-other`;
    try {
      mkdirSync(join(repository, "sub"));
      mkdirSync(sibling);
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-sub", "--role", "reviewer"], { cwd: join(repository, "sub"), env: environment });
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-sibling", "--role", "reviewer", "--cwd", repository], { cwd: root, env: environment });
      const later = advance(repository);
      writeGhStub(bin, [pullRequestWithVerdict(head, later)], "OPEN", "main", {}, [{ number: 12, headSha: later }]);
      writeCrushStub(bin, {});
      const model = { id: "model-b", providerID: "provider-b", variant: "high" };
      writeOpenCodeFixture(storePath, {
        sessions: [
          { id: "oc-sub", directory: repository, model, cost: 0.4, timeCreated: BASE_TIME + 600_000 },
          { id: "oc-sibling", directory: sibling, model, cost: 0.3, timeCreated: BASE_TIME + 620_000 },
        ],
      });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      const records = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect(records.map((record) => [record.sessionId, record.headSha, record.prNumber]).sort()).toEqual([["oc-sibling", null, null], ["oc-sub", head, 12]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode reviewer marked in an outer checkout cannot own a nested checkout's verdict", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-nested-checkout-");
    const nested = join(repository, "nested");
    try {
      initForeignCheckout(nested);
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-nested", "--role", "reviewer"], { cwd: repository, env: environment });
      writeGhStub(bin, [pullRequestWithVerdict(head, head)], "OPEN", "main", {}, [{ number: 12, headSha: head }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, nested, [{ id: "oc-nested", cost: 0.4, at: BASE_TIME + 600_000 }]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      const [record] = readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"));
      expect({ repo: record.repo, headSha: record.headSha, prNumber: record.prNumber, linkedSessions: report(environment).reviewsByReviewer.reduce((sum: number, row: { linkedSessions: number }) => sum + row.linkedSessions, 0) }).toEqual({ repo: "unrelated-owner/foreign", headSha: null, prNumber: null, linkedSessions: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an OpenCode session synced as an implementer and marked a reviewer later takes the commit it was marked at", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-reviewed-late-");
    try {
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      writeGhStub(bin, [samplePullRequest({ headRefOid: head })], "OPEN", "main", {}, [{ number: 12, headSha: head }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, repository, [{ id: "oc-late", cost: 0.4, at: BASE_TIME + 600_000 }]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readAttemptRecords(telemetryRoot)[0]).toMatchObject({ sessionId: "oc-late", headSha: head });

      const reviewed = advance(repository);
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-late", "--role", "reviewer"], { cwd: repository, env: environment });
      writeFileSync(join(repository, "LATEST.md"), "latest\n");
      execFileSync("git", ["-C", repository, "add", "LATEST.md"]);
      execFileSync("git", ["-C", repository, "commit", "--quiet", "-m", "latest"]);
      writeGhStub(bin, [pullRequestWithVerdict(reviewed, laterHead)], "OPEN", "main", {}, [{ number: 12, headSha: laterHead }]);
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "oc-late", role: "reviewer", headSha: reviewed, prNumber: 12 });
      expect(report(environment).reviewsByReviewer[0]).toMatchObject({ reviews: 1, linkedSessions: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("two PRs on the reviewer's branch at the reviewed commit leave the session unlinked", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-branch-ambiguous-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeGhStub(
        bin,
        [pullRequestWithVerdict(head, head, 12), pullRequestWithVerdict(head, head, 13)],
        "OPEN",
        "main",
        {},
        [{ number: 12, headSha: head }, { number: 13, headSha: head }],
      );
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-branch-ambiguous");
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "codex-branch-ambiguous", branch: "issue-331", prNumber: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a PR at the reviewed commit on the branch and another at it elsewhere leave the session unlinked", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("crush-branch-and-commit-");
    try {
      // The branch list shows only PR 12; the commit lookup also shows PR 13 at that commit.
      writeGhStub(bin, [pullRequestWithVerdict(head, head, 12)], "OPEN", "main", {}, [{ number: 12, headSha: head }, { number: 13, headSha: head }]);
      writeCrushStub(bin, {
        "crush-rev": { meta: { cost: 0.2 }, messages: [{ role: "assistant", created: "2026-11-01T10:12:00Z", model: "model-b", provider: "provider-b" }] },
      });
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), CRUSH_CWD: repository, TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--role", "reviewer"], { cwd: repository, env: { ...environment, CRUSH_SESSION_ID: "crush-rev" } });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: repository, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "crush-rev", prNumber: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["commit failed", "branch failed", "commit unreadable", "branch unreadable", "commit incomplete", "branch incomplete", "branch limit"])("reviewer lookup waits for complete evidence: %s", (problem) => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-lookup-incomplete-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      const exact = pullRequestWithVerdict(head, head);
      const containing = [{ number: 12, headSha: head }];
      const overrides: Record<string, { branch?: string | null; commit?: string | null }> = {
        "commit failed": { commit: null },
        "branch failed": { branch: null },
        "commit unreadable": { commit: "not-json" },
        "branch unreadable": { branch: "not-json" },
        "commit incomplete": { commit: JSON.stringify([[{ number: 12, head: { sha: head } }, { number: 13 }]]) },
        "branch incomplete": { branch: JSON.stringify([exact, { number: 13 }]) },
        "branch limit": { branch: JSON.stringify([exact, ...Array.from({ length: 99 }, (_, index) => samplePullRequest({ number: index + 13, headRefOid: laterHead }))]) },
      };
      writeGhStub(bin, [exact], "OPEN", "main", {}, containing, overrides[problem]);
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-incomplete");
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      const syncLink = () => {
        execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
        return {
          prNumber: readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0].prNumber,
          linkedSessions: report(environment).reviewsByReviewer.reduce((sum: number, row: { linkedSessions: number }) => sum + row.linkedSessions, 0),
        };
      };
      const degraded = syncLink();
      // Recovery can reveal another exact-head match on a later API page.
      writeGhStub(bin, [exact], "OPEN", "main", {}, [...containing, { number: 13, headSha: head }], {
        commit: JSON.stringify([[{ number: 12, head: { sha: head } }], [{ number: 13, head: { sha: head } }]]),
      });
      const ambiguous = syncLink();
      writeGhStub(bin, [exact], "OPEN", "main", {}, []);
      const unique = syncLink();
      expect({ degraded, ambiguous, unique }).toEqual({
        degraded: { prNumber: null, linkedSessions: 0 },
        ambiguous: { prNumber: null, linkedSessions: 0 },
        unique: { prNumber: 12, linkedSessions: 1 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("on the reviewer's branch, the one PR at the reviewed commit wins over a PR stacked on it", () => {
    const { root, home, bin, repository, telemetryRoot, head } = setup("codex-branch-stacked-");
    const logPath = join(root, "codex-review.jsonl");
    try {
      writeGhStub(
        bin,
        [pullRequestWithVerdict(head, laterHead, 13), pullRequestWithVerdict(head, head, 12)],
        "OPEN",
        "main",
        {},
        [{ number: 13, headSha: laterHead }, { number: 12, headSha: head }],
      );
      writeCrushStub(bin, {});
      codexLog(logPath, "codex-branch-stacked");
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, join(root, "missing.db")), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "codex", "--role", "reviewer", "--codex-log", logPath, "--cwd", repository, "--model", "gpt-x", "--started-at", "2026-11-01T10:10:00Z"], { cwd: root, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl"))[0]).toMatchObject({ sessionId: "codex-branch-stacked", branch: "issue-331", prNumber: 12 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a subagent reviewer session never owns its parent's verdict", () => {
    const verdict = review({ headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", commentedAt: "2026-10-01T10:05:00Z" });
    const parent = reviewerSession({ harness: "opencode" });
    const child = reviewerSession({ harness: "opencode", sessionId: "reviewer-1-child", parentSessionId: "reviewer-1", recordedCost: 0.1, wallSeconds: 30 });

    expect(joinReviewSessions([verdict], [child])[0].session).toBeNull();
    expect(joinReviewSessions([verdict], [parent, child])[0].session?.sessionId).toBe("reviewer-1");
    expect(joinReviewSessions([verdict], [child, parent])[0].session?.sessionId).toBe("reviewer-1");
    // Two independent reviewer sessions are still ambiguous, with or without a child.
    expect(joinReviewSessions([verdict], [parent, child, reviewerSession({ harness: "opencode", sessionId: "reviewer-2" })])[0].session).toBeNull();

    const [row] = summarizeReviewsByReviewer([verdict], [parent, child]);
    expect(row).toMatchObject({ reviews: 1, linkedSessions: 1, recordedCost: 0.3, wallSeconds: 90 });
  });

  test("an OpenCode subagent reviewer leaves its parent's verdict, cost and wall time with the parent in the report", () => {
    const { root, home, bin, repository, storePath, telemetryRoot, head } = setup("opencode-child-owner-");
    try {
      writeGhStub(bin, [pullRequestWithVerdict(head, head)], "OPEN", "main", {}, [{ number: 12, headSha: head }]);
      writeCrushStub(bin, {});
      reviewerStore(storePath, repository, [
        { id: "oc-rev", cost: 0.4, at: BASE_TIME + 600_000 },
        { id: "oc-rev-child", parentId: "oc-rev", cost: 0.1, at: BASE_TIME + 610_000 },
      ]);
      const environment = { ...openCodeEnvironment(telemetryRoot, bin, home, storePath), TRACER_REVIEWER_LOGINS: "reviewer" };
      execFileSync("bun", [telemetryCli, "mark", "--harness", "opencode", "--session", "oc-rev", "--role", "reviewer"], { cwd: repository, env: environment });
      execFileSync("bun", [telemetryCli, "sync"], { cwd: root, env: environment });
      expect(readJsonlRecords(join(telemetryRoot, "review-sessions.jsonl")).map((record) => record.sessionId)).toEqual(["oc-rev", "oc-rev-child"]);
      const [row] = report(environment).reviewsByReviewer;
      expect(row).toMatchObject({ reviews: 1, linkedSessions: 1, recordedCost: 0.4 });
      const text = execFileSync("bun", [telemetryCli, "report", "--no-sync"], { encoding: "utf8", env: environment });
      expect(text).toContain("Reviewer sessions without a joined verdict: 0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
