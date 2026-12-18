import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import type { Comment, Verdict } from "./verdict";
import { parseGateReviewMetadata } from "./verdict";
import {
  evaluateFixPassCompletion,
  evaluateReviewGateEligibility,
  countCorrectiveRounds,
  formatDispositionLedgerRow,
  hasNewDurableDisposition,
  recordFailedAttempt,
  retryDelayMs,
  type AttemptState,
  type EligibilityInput,
} from "./review-gate-eligibility";

const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const now = 3_000_000;
const pullRequestNumber = 98;
const trustedReviewerLogins = ["review-bot"];

function makeComment(verdict: Verdict, sha = headSha, round = 0): Comment {
  const blockingSet = verdict === "needs-fix" ? "src/api.ts" : "";
  const nextAction = verdict === "needs-fix"
    ? `from-pr-review https://github.com/acme/repo/pull/${pullRequestNumber}`
    : verdict === "merge-candidate"
      ? `gh pr merge ${pullRequestNumber} --squash --match-head-commit ${sha}`
      : verdict === "needs-human"
        ? `gh pr view ${pullRequestNumber} --web`
        : `gh pr checks ${pullRequestNumber}`;
  return {
    author: { login: "review-bot" },
    body: `## review-gate: ${verdict}\nhead-sha: ${sha}\nreview-round: ${round}\nreviewed-files: 1\nblocking-set: ${blockingSet}\nnext-action: ${nextAction}\n`,
    createdAt: "2026-09-27T00:00:00Z",
  };
}

function input(overrides: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    pullRequestNumber,
    currentHeadSha: headSha,
    currentLabels: ["gate:needs-fix"],
    comments: [makeComment("needs-fix")],
    trustedReviewerLogins,
    correctiveReviewHistory: [],
    priorAttempt: null,
    now,
    ...overrides,
  };
}

describe("evaluateReviewGateEligibility", () => {
  test("dispatches a current trusted needs-fix verdict once for the PR head", () => {
    expect(evaluateReviewGateEligibility(input())).toEqual({
      kind: "dispatch",
      verdict: expect.objectContaining({ verdict: "needs-fix", headSha }),
      attempt: { headSha, status: "in-progress", attempts: 1, lastAttemptAt: now, nextRetryAt: null, verdictKey: expect.any(String) },
    });
  });

  test("fails closed when the allowlist is missing or empty", () => {
    expect(evaluateReviewGateEligibility(input({ trustedReviewerLogins: [] }))).toEqual({
      kind: "stop",
      reason: "missing-allowlist",
    });
    expect(evaluateReviewGateEligibility(input({ trustedReviewerLogins: [" "] }))).toEqual({
      kind: "stop",
      reason: "missing-allowlist",
    });
  });

  test("ignores untrusted comments while allowing a trusted current verdict", () => {
    const trusted = makeComment("needs-fix");
    const untrusted = { ...trusted, author: { login: "attacker" }, createdAt: "2026-09-28T00:00:00Z" };
    expect(evaluateReviewGateEligibility(input({ comments: [trusted, untrusted] })).kind).toBe("dispatch");
  });

  test("stops when only an untrusted marker comment is available", () => {
    const untrusted = { ...makeComment("needs-fix"), author: { login: "attacker" } };
    expect(evaluateReviewGateEligibility(input({ comments: [untrusted] }))).toEqual({
      kind: "stop",
      reason: "untrusted-comment",
    });
  });

  test("stops on malformed trusted verdict comments", () => {
    const malformed = { ...makeComment("needs-fix"), body: "## review-gate: needs-fix\nhead-sha: invalid\n" };
    expect(evaluateReviewGateEligibility(input({ comments: [malformed] }))).toEqual({
      kind: "stop",
      reason: "malformed-verdict",
    });
  });

  test("stops on stale verdicts and labels that do not match the current verdict", () => {
    expect(evaluateReviewGateEligibility(input({ comments: [makeComment("needs-fix", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")] }))).toMatchObject({
      kind: "stop",
      reason: "stale-verdict",
    });
    expect(evaluateReviewGateEligibility(input({ currentLabels: ["gate:merge-candidate"] }))).toMatchObject({
      kind: "stop",
      reason: "verdict-label-mismatch",
    });
    expect(evaluateReviewGateEligibility(input({ currentLabels: ["gate:needs-fix", "gate:blocked"] }))).toMatchObject({
      kind: "stop",
      reason: "verdict-label-mismatch",
    });
  });

  test("makes current needs-human notify-only with the validated next action", () => {
    const decision = evaluateReviewGateEligibility(input({
      currentLabels: ["gate:needs-human"],
      comments: [makeComment("needs-human")],
    }));
    expect(decision).toMatchObject({
      kind: "notify-only",
      nextAction: `gh pr view ${pullRequestNumber} --web`,
      verdict: { verdict: "needs-human", headSha },
    });
    expect(decision).not.toHaveProperty("merge");
  });

  test.each(["merge-candidate", "blocked"] as const)("does not dispatch %s", (verdict) => {
    expect(evaluateReviewGateEligibility(input({
      currentLabels: [verdict === "blocked" ? "gate:blocked" : "gate:merge-candidate"],
      comments: [makeComment(verdict)],
    }))).toMatchObject({ kind: "stop", reason: "non-actionable-verdict" });
  });

  test("counts corrective rounds from changed files intersecting prior blocking targets", () => {
    const baseline = { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: [], rebaseline: true };
    const nonCorrectiveReviews = [
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["README.md"], rebaseline: false },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["docs/guide.md"], rebaseline: false },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["tooling/other.ts"], rebaseline: false },
    ];
    expect(countCorrectiveRounds([baseline, ...nonCorrectiveReviews])).toBe(0);
    expect(countCorrectiveRounds([
      { blockingTargets: [], changedFilesSincePrevious: [], rebaseline: true },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: [], rebaseline: false },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["src/api.ts"], rebaseline: false },
    ])).toBe(1);
    expect(evaluateReviewGateEligibility(input({
      comments: [makeComment("needs-fix", headSha, 3)],
      correctiveReviewHistory: [baseline, ...nonCorrectiveReviews],
    })).kind).toBe("dispatch");

    const correctiveReviews = [
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["src/api.ts"], rebaseline: false },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["src/api.ts"], rebaseline: false },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["src/api.ts"], rebaseline: false },
    ];
    expect(countCorrectiveRounds([baseline, ...correctiveReviews])).toBe(3);
    expect(countCorrectiveRounds([
      baseline,
      ...correctiveReviews.slice(0, 2),
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["README.md"], rebaseline: true },
      { blockingTargets: ["src/api.ts"], changedFilesSincePrevious: ["src/api.ts"], rebaseline: false },
    ])).toBe(1);
    expect(evaluateReviewGateEligibility(input({
      comments: [makeComment("needs-fix", headSha, 3)],
      correctiveReviewHistory: [baseline, ...correctiveReviews],
    }))).toMatchObject({ kind: "stop", reason: "circuit-breaker" });
  });

  test("keeps needs-human notify-only when the corrective-round breaker has been reached", () => {
    const decision = evaluateReviewGateEligibility(input({
      currentLabels: ["gate:needs-human"],
      comments: [makeComment("needs-human", headSha, 3)],
    }));
    expect(decision).toMatchObject({ kind: "notify-only", verdict: { reviewRound: 3 } });
  });

  test("does not dispatch a duplicate completed or still-running PR/head attempt", () => {
    const completed: AttemptState = { headSha, status: "completed", attempts: 1, lastAttemptAt: now, nextRetryAt: null };
    const active: AttemptState = { ...completed, status: "in-progress" };
    expect(evaluateReviewGateEligibility(input({ priorAttempt: completed }))).toMatchObject({ kind: "stop", reason: "already-completed" });
    expect(evaluateReviewGateEligibility(input({ priorAttempt: active }))).toMatchObject({ kind: "stop", reason: "attempt-in-progress" });
    expect(evaluateReviewGateEligibility(input({ priorAttempt: active, now: now + 300_000, staleInProgressTimeoutMs: 300_000 }))).toMatchObject({
      kind: "dispatch",
      attempt: { attempts: 2 },
    });
  });

  test("dispatches a newer trusted needs-fix verdict at an unchanged head after a completed PR-body-only fix, and never repeats either verdict", () => {
    const first = evaluateReviewGateEligibility(input());
    expect(first.kind).toBe("dispatch");
    if (first.kind !== "dispatch") return;
    // The PR-body-only fix completed without moving the head.
    const completedFirst: AttemptState = { ...first.attempt, status: "completed" };
    expect(evaluateReviewGateEligibility(input({ priorAttempt: completedFirst }))).toMatchObject({ kind: "stop", reason: "already-completed" });

    const newer: Comment = { ...makeComment("needs-fix", headSha, 1), createdAt: "2026-09-28T00:00:00Z" };
    const second = evaluateReviewGateEligibility(input({ comments: [makeComment("needs-fix"), newer], priorAttempt: completedFirst, now: now + 1_000 }));
    expect(second).toMatchObject({
      kind: "dispatch",
      verdict: { headSha, reviewRound: 1, commentedAt: "2026-09-28T00:00:00Z" },
      attempt: { headSha, status: "in-progress", attempts: 1, lastAttemptAt: now + 1_000 },
    });
    if (second.kind !== "dispatch") return;
    expect(second.attempt.verdictKey).not.toBe(completedFirst.verdictKey);

    const completedSecond: AttemptState = { ...second.attempt, status: "completed" };
    expect(evaluateReviewGateEligibility(input({ comments: [makeComment("needs-fix"), newer], priorAttempt: completedSecond, now: now + 2_000 })))
      .toMatchObject({ kind: "stop", reason: "already-completed" });
  });

  test("waits for retry timing, then creates one incremented attempt", () => {
    const failed: AttemptState = { headSha, status: "failed", attempts: 2, lastAttemptAt: now - 120_000, nextRetryAt: now + 1 };
    expect(evaluateReviewGateEligibility(input({ priorAttempt: failed }))).toMatchObject({ kind: "stop", reason: "retry-not-due" });
    expect(evaluateReviewGateEligibility(input({ priorAttempt: { ...failed, nextRetryAt: now } }))).toMatchObject({
      kind: "dispatch",
      attempt: { headSha, status: "in-progress", attempts: 3, lastAttemptAt: now },
    });
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(120_000);
    expect(retryDelayMs(20)).toBe(3_600_000);
  });

  test("stops at the attempt limit and resets the counter for a new head", () => {
    const exhausted: AttemptState = { headSha, status: "failed", attempts: 5, lastAttemptAt: now, nextRetryAt: now };
    expect(evaluateReviewGateEligibility(input({ priorAttempt: exhausted }))).toMatchObject({ kind: "stop", reason: "attempt-limit" });
    expect(recordFailedAttempt({ ...exhausted, attempts: 5 }, now).status).toBe("escalated");
    const newHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect(evaluateReviewGateEligibility(input({
      currentHeadSha: newHead,
      comments: [makeComment("needs-fix", newHead)],
      priorAttempt: exhausted,
    }))).toMatchObject({ kind: "dispatch", attempt: { headSha: newHead, attempts: 1 } });
  });
});

describe("evaluateFixPassCompletion", () => {
  test("rejects a zero-exit worker with no verified progress or durable disposition", () => {
    expect(evaluateFixPassCompletion({ exitCode: 0, verifiedPrProgress: false, durableDispositionRecorded: false })).toEqual({
      kind: "failed",
      reason: "no-progress",
    });
  });

  test("records backoff after failure and escalates when the attempt limit is reached", () => {
    const active: AttemptState = { headSha, status: "in-progress", attempts: 2, lastAttemptAt: now, nextRetryAt: null };
    expect(recordFailedAttempt(active, now)).toEqual({
      headSha,
      status: "failed",
      attempts: 2,
      lastAttemptAt: now,
      nextRetryAt: now + 120_000,
    });
    expect(recordFailedAttempt({ ...active, attempts: 5 }, now)).toMatchObject({ status: "escalated", nextRetryAt: null });
  });

  test("accepts verified PR progress or a durable disposition", () => {
    expect(evaluateFixPassCompletion({ exitCode: 0, verifiedPrProgress: true, durableDispositionRecorded: false })).toEqual({ kind: "completed" });
    expect(evaluateFixPassCompletion({ exitCode: 0, verifiedPrProgress: false, durableDispositionRecorded: true })).toEqual({ kind: "completed" });
  });

  test("requires an attributable PR-specific ledger covering every needs-fix target", () => {
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      changedFilesSinceHead: ["tooling/lib/review-gate-eligibility.ts"],
      blockingFindings: [
        { targets: ["tooling/lib/review-gate-eligibility.ts"], severity: "high", finding: "eligibility" },
        { targets: ["tooling/review-gate-poller/poller.ts"], severity: "high", finding: "progress" },
      ],
    };
    const comment: Comment = {
      author: { login: "agent" },
      createdAt: "2026-09-28T00:00:00Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n\nDisposition ledger:\nthread 1 | tooling/lib/review-gate-eligibility.ts | finding: eligibility | severity: high | disposition: defer | reasoning: out of scope | left open: tracked\nthread 2 | tooling/review-gate-poller/poller.ts | finding: progress | severity: high | disposition: follow-up-issue | reasoning: tracked separately | issue: #123\n\nNext action: review-gate https://github.com/acme/repo/pull/${pullRequestNumber}`,
    };
    expect(hasNewDurableDisposition([], [comment], context)).toBe(true);
    expect(hasNewDurableDisposition([comment], [comment], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, author: { login: "bystander" } }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("acme/repo#98", "acme/other#98") }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("head SHA (before → after):", "repeated\nhead SHA (before → after):") }], context)).toBe(true);
    expect(hasNewDurableDisposition([], [{ ...comment, body: `${comment.body}\nPR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nDisposition ledger:\nthread 3 | src/api.ts | finding: second report | severity: high | disposition: defer | reasoning: conflicts | left open: tracked` }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("thread 2 | tooling/review-gate-poller/poller.ts | finding: progress | severity: high | disposition: follow-up-issue | reasoning: tracked separately | issue: #123\n", "") }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("head SHA (before → after):", "head SHA:") }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("disposition: defer | reasoning: out of scope | left open: tracked", "disposition: fix-now | reasoning: applied | done: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") }], context)).toBe(true);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("Disposition ledger:", "Disposition ledger:\nunexpected chatter") }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("disposition: defer | reasoning: out of scope | left open: tracked", "disposition: fix-now | reasoning: applied | done: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") }], { ...context, changedFilesSinceHead: [] })).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("disposition: defer | reasoning: out of scope | left open: tracked", "disposition: fix-now | reasoning: applied | done: cccccccccccccccccccccccccccccccccccccccc") }], context)).toBe(false);
    expect(hasNewDurableDisposition([], [comment], { ...context, resultingHeadSha: "invalid" })).toBe(false);
    expect(hasNewDurableDisposition([], [{ ...comment, body: comment.body.replace("PR: acme/repo#98", "PR: acme/repo#99") }], context)).toBe(false);
    const sameFileFindings = {
      ...context,
      blockingFindings: [
        { targets: ["tooling/lib/review-gate-eligibility.ts"], severity: "high", finding: "eligibility" },
        { targets: ["tooling/lib/review-gate-eligibility.ts"], severity: "high", finding: "second finding" },
      ],
    };
    expect(hasNewDurableDisposition([], [comment], sameFileFindings)).toBe(false);
    const malformedSecondRow = {
      ...comment,
      body: comment.body.replace(
        "thread 2 | tooling/review-gate-poller/poller.ts | finding: progress | severity: high | disposition: follow-up-issue | reasoning: tracked separately | issue: #123",
        "thread 2 | tooling/review-gate-poller/poller.ts | finding: progress | severity: high | disposition: invalid | reasoning: tracked separately | issue: #123",
      ),
    };
    expect(hasNewDurableDisposition([], [malformedSecondRow], context)).toBe(false);
    const unrelatedSameFileFinding = {
      ...comment,
      body: comment.body.replace("finding: eligibility", "finding: unrelated").replace(
        "tooling/review-gate-poller/poller.ts | finding: progress",
        "tooling/lib/review-gate-eligibility.ts | finding: progress",
      ),
    };
    expect(hasNewDurableDisposition([], [unrelatedSameFileFinding], sameFileFindings)).toBe(false);
  });

  test("accepts gate-only and merged ledger source identities without fabricating thread ids", () => {
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      changedFilesSinceHead: ["src/api.ts"],
      blockingFindings: [{ targets: ["src/api.ts"], severity: "high", finding: "missing guard" }],
    };
    const makeLedgerComment = (source: string): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:00Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${context.resultingHeadSha}\n\nDisposition ledger:\n${source} | src/api.ts | finding: missing guard | severity: high | disposition: fix-now | reasoning: valid blocking finding | done: ${context.resultingHeadSha}\n\nNext action: review-gate https://github.com/acme/repo/pull/${pullRequestNumber}`,
    });

    expect(hasNewDurableDisposition([], [makeLedgerComment("gate https://github.com/acme/repo/pull/98#issuecomment-1#finding-1")], context)).toBe(true);
    expect(hasNewDurableDisposition([], [makeLedgerComment("thread 7 + gate https://github.com/acme/repo/pull/98#issuecomment-1#finding-1")], context)).toBe(true);
    expect(hasNewDurableDisposition([], [makeLedgerComment("gate https://github.com/acme/repo/pull/98#issuecomment-1")], context)).toBe(false);
    expect(hasNewDurableDisposition([], [makeLedgerComment("gate not-a-finding-identity")], context)).toBe(false);
  });

  test("matches a finding whose text contains a pipe through one shared ledger-cell escape", () => {
    const resultingHeadSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha,
      changedFilesSinceHead: ["src/api.ts"],
      blockingFindings: [{ targets: ["src/api.ts"], severity: "high", finding: "guard reads `a || b` and C:\\tmp\\x" }],
    };
    const source = "gate https://github.com/acme/repo/pull/98#issuecomment-1#finding-1";
    const handoff = (row: string): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-17T00:00:00Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${resultingHeadSha}\n\nDisposition ledger:\n${row}\n\nNext action: review-gate https://github.com/acme/repo/pull/${pullRequestNumber}`,
    });
    // Escaped by hand: a literal pipe is \| and a literal backslash is \\.
    const escapedRow = `${source} | src/api.ts | finding: guard reads \`a \\|\\| b\` and C:\\\\tmp\\\\x | severity: high | disposition: fix-now | reasoning: valid | done: ${resultingHeadSha}`;
    expect(hasNewDurableDisposition([], [handoff(escapedRow)], context)).toBe(true);
    // The writer produces the same row.
    expect(formatDispositionLedgerRow({
      source,
      targets: ["src/api.ts"],
      finding: context.blockingFindings[0].finding,
      severity: "high",
      disposition: "fix-now",
      reasoning: "valid",
      outcome: `done: ${resultingHeadSha}`,
    })).toBe(escapedRow);
    // An unescaped pipe splits the row into extra cells and fails closed.
    expect(hasNewDurableDisposition([], [handoff(escapedRow.replace("\\|\\|", "||"))], context)).toBe(false);
  });

  test("requires correction evidence or a pushed code pass for a PR-body metadata disposition", () => {
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha: headSha,
      changedFilesSinceHead: [],
      blockingFindings: [{ targets: ["PR body"], severity: "high", finding: "evidence SHA is stale" }],
    };
    const handoff: Comment = {
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:00Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${headSha}\n\nDisposition ledger:\ngate https://github.com/acme/repo/pull/98#issuecomment-1#finding-1 | PR body | finding: evidence SHA is stale | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body https://github.com/acme/repo/pull/98#issuecomment-999\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/98`,
    };
    expect(hasNewDurableDisposition([], [{ ...handoff, body: handoff.body.replace("done: PR body https://github.com/acme/repo/pull/98#issuecomment-999", "done: PR body") }], context)).toBe(false);
    const newHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect(hasNewDurableDisposition([], [{ ...handoff, body: handoff.body.replace("done: PR body https://github.com/acme/repo/pull/98#issuecomment-999", "done: PR body").replace(`head SHA (before → after): ${headSha} → ${headSha}`, `head SHA (before → after): ${headSha} → ${newHead}`) }], { ...context, resultingHeadSha: newHead })).toBe(true);
  });

  test("binds a verified PR-body correction record to its comment URL, prior trusted verdict, and body-change record, including a merged thread/gate source", () => {
    const verdictUrl = "https://github.com/acme/repo/pull/98#issuecomment-1";
    const correctionUrl = "https://github.com/acme/repo/pull/98#issuecomment-20";
    const beforeBody = "Old PR body text";
    const afterBody = "New PR body text";
    const beforeHash = createHash("sha256").update(beforeBody).digest("hex");
    const afterHash = createHash("sha256").update(afterBody).digest("hex");
    const verdictBody = `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: PR body\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n\n### Standards\n- No blocking findings.\n\n### Spec\n- [high] [fix-now] PR body — evidence SHA is stale.\n`;
    const verdictComment: Comment & { url: string } = {
      author: { login: "reviewer" },
      createdAt: "2026-12-16T00:00:00Z",
      url: verdictUrl,
      body: verdictBody,
    };
    const identity = createHash("sha256").update(JSON.stringify({
      author: "reviewer",
      bodyHash: createHash("sha256").update(verdictBody).digest("hex"),
      commentedAt: verdictComment.createdAt,
      url: verdictUrl,
      headSha,
    })).digest("hex");
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha: headSha,
      changedFilesSinceHead: [],
      blockingFindings: [{ targets: ["PR body"], severity: "high", finding: "evidence SHA is stale" }],
      selectedVerdict: verdictComment,
      trustedReviewerLogins: ["reviewer"],
      prBody: afterBody,
      prBodyBefore: beforeBody,
    };
    const makeHandoff = (url = correctionUrl, source = `gate ${verdictUrl}#finding-1`): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:02Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${headSha}\n\nDisposition ledger:\n${source} | PR body | finding: evidence SHA is stale | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body ${url}\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/98`,
    });
    const makeCorrection = (overrides: { body?: string; url?: string } = {}): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:01Z",
      url: overrides.url ?? correctionUrl,
      body: overrides.body ?? `<!-- review-gate-body-correction:${headSha}:${identity}:${beforeHash}:${afterHash} -->\n## Verified Review Gate PR-body correction\n\n- Prior trusted verdict: ${verdictUrl}\n- Reviewed head: ${headSha}\n- Previous PR body SHA-256: ${beforeHash}\n- Corrected PR body SHA-256: ${afterHash}\n- Record author: agent\n- Exact changed lines are HTML-escaped below.\n\nBefore PR body:\n${beforeBody}\n\nAfter PR body:\n${afterBody}\n`,
    });

    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(), makeCorrection()], context)).toBe(true);
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(correctionUrl, `thread 7 + gate ${verdictUrl}#finding-1`), makeCorrection()], context)).toBe(true);
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(correctionUrl, `thread 7 + gate https://github.com/acme/repo/pull/98#issuecomment-3#finding-1`), makeCorrection()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff("https://github.com/acme/repo/pull/98#issuecomment-21"), makeCorrection()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(), makeCorrection({ url: "https://github.com/acme/repo/pull/98#issuecomment-21" })], context)).toBe(false);
    const wrongPriorVerdict = makeCorrection().body.replace(`- Prior trusted verdict: ${verdictUrl}`, "- Prior trusted verdict: https://github.com/acme/repo/pull/98#issuecomment-3");
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(), makeCorrection({ body: wrongPriorVerdict })], context)).toBe(false);
    const wrongPriorIdentity = makeCorrection().body.replace(`:${identity}:`, `:${"0".repeat(64)}:`);
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(), makeCorrection({ body: wrongPriorIdentity })], context)).toBe(false);
    const markerOnly = `<!-- review-gate-body-correction:${headSha}:${identity}:${beforeHash}:${afterHash} -->\n## Verified Review Gate PR-body correction\n\n- Prior trusted verdict: ${verdictUrl}\n- Reviewed head: ${headSha}\n`;
    expect(hasNewDurableDisposition([], [verdictComment, makeHandoff(), makeCorrection({ body: markerOnly })], context)).toBe(false);
  });

  test("binds a same-head PR-body correction to the dispatched trusted verdict, its sole PR-body blocker, and the escaped before/after snapshots of the live body", () => {
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const trustedUrl = "https://github.com/acme/repo/pull/98#issuecomment-1";
    const untrustedUrl = "https://github.com/acme/repo/pull/98#issuecomment-2";
    const newerUrl = "https://github.com/acme/repo/pull/98#issuecomment-3";
    const correctionUrl = "https://github.com/acme/repo/pull/98#issuecomment-20";
    const beforeBody = "Head: <old> & stale\nAfter PR body:\nquoted label inside the old body";
    const afterBody = "Head: <new> & fresh > old";
    const verdictBody = (blockingSet = "PR body") => `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: ${blockingSet}\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n\n### Standards\n- No blocking findings.\n\n### Spec\n- [high] [fix-now] PR body — evidence SHA is stale.\n`;
    const makeVerdict = (login: string, url: string, createdAt: string, body = verdictBody()): Comment & { url: string } => ({ author: { login }, createdAt, url, body });
    const trustedVerdict = makeVerdict("reviewer", trustedUrl, "2026-12-16T00:00:00Z");
    const untrustedVerdict = makeVerdict("mallory", untrustedUrl, "2026-12-16T00:00:00Z");
    const newerVerdict = makeVerdict("reviewer", newerUrl, "2026-12-16T00:00:05Z");
    const identityOf = (verdict: Comment & { url: string }) => sha256(JSON.stringify({
      author: verdict.author!.login.toLowerCase(),
      bodyHash: sha256(verdict.body),
      commentedAt: verdict.createdAt,
      url: verdict.url,
      headSha,
    }));
    const record = (options: { verdict?: Comment & { url: string }; before?: string; after?: string; beforeHash?: string; afterHash?: string; snapshots?: string } = {}) => {
      const verdict = options.verdict ?? trustedVerdict;
      const before = options.before ?? beforeBody;
      const after = options.after ?? afterBody;
      const beforeHash = options.beforeHash ?? sha256(before);
      const afterHash = options.afterHash ?? sha256(after);
      const snapshots = options.snapshots ?? escapeHtml(`Before PR body:\n${before}\n\nAfter PR body:\n${after}`);
      return `<!-- review-gate-body-correction:${headSha}:${identityOf(verdict)}:${beforeHash}:${afterHash} -->\n## Verified Review Gate PR-body correction\n\n- Prior trusted verdict: ${verdict.url}\n- Reviewed head: ${headSha}\n- Previous PR body SHA-256: ${beforeHash}\n- Corrected PR body SHA-256: ${afterHash}\n- Record author: agent\n- Exact changed lines are HTML-escaped below.\n\n${snapshots}`;
    };
    const correction = (body = record()): Comment => ({ author: { login: "agent" }, createdAt: "2026-12-16T00:00:01Z", url: correctionUrl, body });
    const handoff = (verdictUrl = trustedUrl, source = `gate ${verdictUrl}#finding-1`): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:02Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${headSha}\n\nDisposition ledger:\n${source} | PR body | finding: evidence SHA is stale | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body ${correctionUrl}\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/98`,
    });
    const prBodyFinding = { targets: ["PR body"], severity: "high", finding: "evidence SHA is stale" };
    const context = {
      repository: "acme/repo",
      pullRequestNumber,
      authorLogin: "agent",
      headSha,
      resultingHeadSha: headSha,
      changedFilesSinceHead: [] as string[],
      blockingFindings: [prBodyFinding],
      selectedVerdict: trustedVerdict as Comment,
      trustedReviewerLogins: ["reviewer"],
      prBody: afterBody as string | null,
      prBodyBefore: beforeBody as string | null,
    };
    const genuine = [trustedVerdict, untrustedVerdict, correction(), handoff()];

    // Positive: escaped snapshots whose before body itself contains the "After PR body:" label.
    expect(hasNewDurableDisposition([], genuine, context)).toBe(true);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), handoff(trustedUrl, `thread 7 + gate ${trustedUrl}#finding-1`)], context)).toBe(true);

    // The dispatched trusted verdict must be passed through and must be the one the record cites.
    expect(hasNewDurableDisposition([], genuine, { ...context, selectedVerdict: undefined })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, trustedReviewerLogins: undefined })).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, untrustedVerdict, correction(record({ verdict: untrustedVerdict })), handoff(untrustedUrl)], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, untrustedVerdict, correction(record({ verdict: untrustedVerdict })), handoff(untrustedUrl)], { ...context, selectedVerdict: untrustedVerdict })).toBe(false);

    // Superseded verdicts: a record against an older trusted verdict, or a newer trusted verdict posted during the run.
    expect(hasNewDurableDisposition([], [trustedVerdict, newerVerdict, correction(), handoff()], { ...context, selectedVerdict: newerVerdict })).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, newerVerdict, correction(), handoff()], context)).toBe(false);

    // PR body must be the sole blocker of the dispatched verdict for a same-head correction.
    const mixedVerdict = makeVerdict("reviewer", trustedUrl, "2026-12-16T00:00:00Z", verdictBody("PR body, src/api.ts"));
    expect(hasNewDurableDisposition([], [mixedVerdict, correction(record({ verdict: mixedVerdict })), handoff()], { ...context, selectedVerdict: mixedVerdict })).toBe(false);

    // Empty or forged snapshots and hashes.
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(record({ before: "" })), handoff()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(record({ snapshots: "Before PR body:\nlabel\n\nAfter PR body:\nlabel" })), handoff()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(record({ beforeHash: "1".repeat(64), afterHash: "2".repeat(64) })), handoff()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(record({ snapshots: `Before PR body:\n${beforeBody}\n\nAfter PR body:\n${afterBody}` })), handoff()], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(record({ before: "tampered", beforeHash: sha256(beforeBody) })), handoff()], context)).toBe(false);

    // The corrected snapshot and hash must match the live PR body.
    expect(hasNewDurableDisposition([], genuine, { ...context, prBody: "Head: <other> & body" })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBody: null })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBody: undefined })).toBe(false);

    // Gate 329 round-2 finding 1: the before snapshot must be the body the dispatcher captured
    // before the pass, not merely self-consistent with its own recomputed hash.
    const invented = "Head: <invented> & never live";
    const fabricated = [trustedVerdict, correction(record({ before: invented })), handoff()];
    expect(hasNewDurableDisposition([], fabricated, { ...context, prBodyBefore: afterBody })).toBe(false);
    expect(hasNewDurableDisposition([], fabricated, context)).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBodyBefore: afterBody })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBodyBefore: null })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBodyBefore: undefined })).toBe(false);
    expect(hasNewDurableDisposition([], genuine, { ...context, prBodyBefore: beforeBody.replace(/\n/g, "\r\n") })).toBe(true);

    // Gate 329 round-2 finding 2: the complete documented handoff, with every section after the
    // ledger, still credits the correction; a malformed row inside the ledger still fails it.
    const fullHandoff = (rows: string[]): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:02Z",
      body: [
        `PR: acme/repo#${pullRequestNumber}`,
        `head SHA (before → after): ${headSha} → ${headSha}`,
        "base: main",
        "",
        "Disposition ledger:",
        ...rows,
        "",
        "Local evidence (bundle, not a readiness claim):",
        "  bun test → 12 pass, 0 fail",
        "",
        `Check-run gate (head SHA ${headSha}):`,
        "  test : success",
        "  required-all-green: true",
        "",
        "Follow-up issues created: none",
        "",
        "Readiness: blocked-on: current-head needs-fix verdict",
        "",
        "Next action: review-gate-autosend https://github.com/acme/repo/pull/98",
      ].join("\n"),
    });
    const row = `gate ${trustedUrl}#finding-1 | PR body | finding: evidence SHA is stale | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body ${correctionUrl}`;
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), fullHandoff([row])], context)).toBe(true);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), fullHandoff([`  ${row}`])], context)).toBe(true);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), fullHandoff([row, "not a ledger row"])], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), fullHandoff([])], context)).toBe(false);
    expect(hasNewDurableDisposition([], [trustedVerdict, correction(), fullHandoff([row])], {
      ...context,
      blockingFindings: [prBodyFinding, { targets: ["src/api.ts"], severity: "high", finding: "uncovered finding" }],
    })).toBe(false);

  });

  test("completes a single multi-target finding from one ledger row and bounded overlapping filenames", () => {
    const newHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const verdictUrl = "https://github.com/acme/repo/pull/98#issuecomment-1";
    const makeContext = (blockingSet: string, findings: string, changedFilesSinceHead: string[]) => {
      const metadata = parseGateReviewMetadata(`blocking-set: ${blockingSet}\n\n### Standards\n${findings}\n`);
      expect(metadata?.blockingFindingsComplete).toBe(true);
      return {
        repository: "acme/repo",
        pullRequestNumber,
        authorLogin: "agent",
        headSha,
        resultingHeadSha: newHead,
        changedFilesSinceHead,
        blockingFindings: metadata?.blockingFindings ?? [],
      };
    };
    const makeLedger = (rows: string): Comment => ({
      author: { login: "agent" },
      createdAt: "2026-12-16T00:00:01Z",
      body: `PR: acme/repo#${pullRequestNumber}\nhead SHA (before → after): ${headSha} → ${newHead}\n\nDisposition ledger:\n${rows}\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/98`,
    });

    const multiContext = makeContext(
      "src/a.ts, src/b.ts",
      "- [high] [fix-now] `src/a.ts`, `src/b.ts` — shared guard missing.",
      ["src/a.ts", "src/b.ts"],
    );
    expect(hasNewDurableDisposition([], [makeLedger(`gate ${verdictUrl}#finding-1 | src/a.ts, src/b.ts | finding: shared guard missing. | severity: high | disposition: fix-now | reasoning: shared guard fix | done: ${newHead}`)], multiContext)).toBe(true);

    const overlappingContext = makeContext(
      "a.ts, data.ts",
      "- [high] [fix-now] `data.ts` — data guard missing.\n- [high] [fix-now] `a.ts` — a guard missing.",
      ["a.ts", "data.ts"],
    );
    expect(hasNewDurableDisposition([], [makeLedger(`gate ${verdictUrl}#finding-1 | data.ts | finding: data guard missing. | severity: high | disposition: fix-now | reasoning: data guard fix | done: ${newHead}\ngate ${verdictUrl}#finding-2 | a.ts | finding: a guard missing. | severity: high | disposition: fix-now | reasoning: a guard fix | done: ${newHead}`)], overlappingContext)).toBe(true);
  });

  test("preserves worker failure regardless of progress", () => {
    expect(evaluateFixPassCompletion({ exitCode: 1, verifiedPrProgress: true, durableDispositionRecorded: true })).toEqual({
      kind: "failed",
      reason: "worker-failed",
    });
  });
});
