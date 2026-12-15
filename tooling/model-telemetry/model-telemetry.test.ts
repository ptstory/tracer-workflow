import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { validatePrBody } from "../../scripts/check-pr-body";
import {
  attributableAllowanceObservations,
  allowlistedSessionFields,
  buildTaskLifecycle,
  identityObservation,
  median,
  normalizeGitHubRemote,
  parseCorrectivePullRequestReferences,
  reviewEvents,
  summarizeSession,
  unsuccessfulSessionSummary,
  validateAllowanceObservation,
  type AllowanceObservation,
  type AttemptRecord,
  type ReviewEvent,
} from "./lib";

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
printf '%s\\n' '${JSON.stringify(persistedPullRequest)}'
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
