import { parseGateBody, parseGateComment, type Comment, type GateComment, type ReviewFinding, type Verdict } from "./verdict";
import { identityKey, verdictRecordIdentity } from "./review-record-identity";

const MAX_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
const STALE_IN_PROGRESS_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_CORRECTIVE_ROUNDS = 2;

const VERDICT_LABELS: Record<Verdict, string> = {
  "merge-candidate": "gate:merge-candidate",
  "needs-fix": "gate:needs-fix",
  "needs-human": "gate:needs-human",
  blocked: "gate:blocked",
};

export type AttemptState = {
  headSha: string;
  status: "in-progress" | "completed" | "failed" | "escalated";
  attempts: number;
  lastAttemptAt: number;
  nextRetryAt: number | null;
};

export type CorrectiveReview = {
  blockingTargets: readonly string[];
  changedFilesSincePrevious: readonly string[];
  rebaseline: boolean;
};

export type EligibilityInput = {
  pullRequestNumber: number;
  currentHeadSha: string;
  currentLabels: readonly string[];
  comments: Comment[];
  trustedReviewerLogins: readonly string[];
  correctiveReviewHistory: readonly CorrectiveReview[];
  priorAttempt: AttemptState | null;
  now: number;
  staleInProgressTimeoutMs?: number;
};

export type EligibilityDecision =
  | { kind: "dispatch"; verdict: GateComment; attempt: AttemptState }
  | { kind: "notify-only"; verdict: GateComment; nextAction: string }
  | { kind: "stop"; reason: string; verdict?: GateComment };

export type CompletionInput = {
  exitCode: number;
  verifiedPrProgress: boolean;
  durableDispositionRecorded: boolean;
};

export type BlockingFinding = ReviewFinding;

export type DurableDispositionContext = {
  repository: string;
  pullRequestNumber: number;
  authorLogin: string;
  headSha: string;
  resultingHeadSha: string;
  changedFilesSinceHead: readonly string[];
  blockingFindings: readonly BlockingFinding[];
};

export type CompletionDecision =
  | { kind: "completed" }
  | { kind: "failed"; reason: "worker-failed" | "no-progress" };

function countCorrectiveRounds(history: readonly CorrectiveReview[]): number {
  let correctiveRounds = 0;
  let previousTargets: readonly string[] = [];
  let hasBaseline = false;

  for (const review of history) {
    if (review.rebaseline) {
      correctiveRounds = 0;
      hasBaseline = true;
    } else if (hasBaseline && review.changedFilesSincePrevious.some((file) => previousTargets.includes(file))) {
      correctiveRounds += 1;
    }
    previousTargets = review.blockingTargets;
  }

  return correctiveRounds;
}

function retryDelayMs(attempts: number): number {
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_DELAY_MS);
}

function freshAttempt(headSha: string, now: number): AttemptState {
  return { headSha, status: "in-progress", attempts: 1, lastAttemptAt: now, nextRetryAt: null };
}

function recordFailedAttempt(previous: AttemptState, now: number, terminal = false): AttemptState {
  const exhausted = previous.attempts >= MAX_ATTEMPTS;
  const status = terminal || exhausted ? "escalated" : "failed";
  return {
    ...previous,
    status,
    nextRetryAt: status === "failed" ? now + retryDelayMs(previous.attempts) : null,
  };
}

function nextAttempt(previous: AttemptState, headSha: string, now: number): AttemptState {
  if (previous.headSha !== headSha) return freshAttempt(headSha, now);
  return {
    headSha,
    status: "in-progress",
    attempts: previous.attempts + 1,
    lastAttemptAt: now,
    nextRetryAt: null,
  };
}

function attemptDecision(input: EligibilityInput, verdict: GateComment): EligibilityDecision {
  const existing = input.priorAttempt;
  if (!existing || existing.headSha !== input.currentHeadSha) {
    return { kind: "dispatch", verdict, attempt: freshAttempt(input.currentHeadSha, input.now) };
  }
  if (existing.status === "completed") return { kind: "stop", reason: "already-completed", verdict };
  if (existing.status === "escalated" || existing.attempts >= MAX_ATTEMPTS) {
    return { kind: "stop", reason: "attempt-limit", verdict };
  }
  if (existing.status === "failed") {
    if (input.now < (existing.nextRetryAt ?? 0)) return { kind: "stop", reason: "retry-not-due", verdict };
    return { kind: "dispatch", verdict, attempt: nextAttempt(existing, input.currentHeadSha, input.now) };
  }
  if (input.now < existing.lastAttemptAt + (input.staleInProgressTimeoutMs ?? STALE_IN_PROGRESS_TIMEOUT_MS)) {
    return { kind: "stop", reason: "attempt-in-progress", verdict };
  }
  return { kind: "dispatch", verdict, attempt: nextAttempt(existing, input.currentHeadSha, input.now) };
}

function validAllowlist(logins: readonly string[]): boolean {
  return logins.some((login) => login.trim().length > 0);
}

function currentVerdictLabel(labels: readonly string[]): string | null {
  const present = Object.values(VERDICT_LABELS).filter((label) => labels.includes(label));
  return present.length === 1 ? present[0] : null;
}

function stop(reason: string, verdict?: GateComment): EligibilityDecision {
  return verdict ? { kind: "stop", reason, verdict } : { kind: "stop", reason };
}

function evaluateReviewGateEligibility(input: EligibilityInput): EligibilityDecision {
  if (!validAllowlist(input.trustedReviewerLogins)) return stop("missing-allowlist");

  let untrustedCommentSeen = false;
  const untrustedComments: string[] = [];
  const parsed = parseGateComment(input.comments, {
    pullRequestNumber: input.pullRequestNumber,
    trustedReviewerLogins: input.trustedReviewerLogins,
  }, (login) => { untrustedComments.push(login); });
  untrustedCommentSeen = untrustedComments.length > 0;
  if (parsed.kind === "none") return stop(untrustedCommentSeen ? "untrusted-comment" : "no-verdict");
  if (parsed.kind === "invalid") return stop("malformed-verdict");

  const verdict = parsed.verdict;
  if (verdict.headSha !== input.currentHeadSha) return stop("stale-verdict", verdict);
  if (currentVerdictLabel(input.currentLabels) !== VERDICT_LABELS[verdict.verdict]) {
    return stop("verdict-label-mismatch", verdict);
  }
  if (verdict.verdict === "needs-human") {
    return verdict.nextAction
      ? { kind: "notify-only", verdict, nextAction: verdict.nextAction }
      : stop("missing-next-action", verdict);
  }
  if (verdict.verdict !== "needs-fix") return stop("non-actionable-verdict", verdict);
  if (countCorrectiveRounds(input.correctiveReviewHistory) > MAX_CORRECTIVE_ROUNDS) return stop("circuit-breaker", verdict);
  return attemptDecision(input, verdict);
}

type LedgerOutcome =
  | { kind: "done-sha"; sha: string }
  | { kind: "pr-body"; url: string | null }
  | { kind: "issue" }
  | { kind: "left-open" }
  | { kind: "reply-posted" }
  | { kind: "handed-back" };

const GATE_SOURCE_PATTERN = /^gate (\S+)#finding-[1-9]\d*$/;
const MERGED_SOURCE_JOIN = " + gate ";

type LedgerSource = { threadId: string | null; gateVerdictUrl: string | null };

// One parser for every ledger source identity, so validation and the PR-body
// correction branch agree on what a gate-only, thread, or merged source names.
function parseLedgerSource(source: string): LedgerSource | null {
  const gateOnly = source.match(GATE_SOURCE_PATTERN);
  if (gateOnly) return { threadId: null, gateVerdictUrl: gateOnly[1] };
  if (!source.startsWith("thread ")) return null;
  const joinIndex = source.indexOf(MERGED_SOURCE_JOIN);
  const threadId = (joinIndex < 0 ? source.slice("thread ".length) : source.slice("thread ".length, joinIndex)).trim();
  if (!threadId) return null;
  if (joinIndex < 0) return { threadId, gateVerdictUrl: null };
  const merged = `gate ${source.slice(joinIndex + MERGED_SOURCE_JOIN.length).trim()}`.match(GATE_SOURCE_PATTERN);
  return merged ? { threadId, gateVerdictUrl: merged[1] } : null;
}

function validLedgerSource(source: string): boolean {
  return parseLedgerSource(source) !== null;
}

function parseLedgerOutcome(value: string): LedgerOutcome | null {
  const outcome = value.trim();
  const doneSha = outcome.match(/^done: ([0-9a-f]{40})$/);
  if (doneSha) return { kind: "done-sha", sha: doneSha[1] };
  const prBody = outcome.match(/^done: PR body(?: (https:\/\/\S+))?$/);
  if (prBody) return { kind: "pr-body", url: prBody[1] ?? null };
  if (/^issue: #\d+$/.test(outcome)) return { kind: "issue" };
  if (/^left open: .+$/.test(outcome)) return { kind: "left-open" };
  if (outcome === "reply posted") return { kind: "reply-posted" };
  if (outcome === "handed back") return { kind: "handed-back" };
  return null;
}

function gateVerdictUrl(source: string): string | null {
  return parseLedgerSource(source)?.gateVerdictUrl ?? null;
}

function prCommentUrl(context: DurableDispositionContext, url: string): boolean {
  const prefix = `https://github.com/${context.repository}/pull/${context.pullRequestNumber}#issuecomment-`;
  return url.startsWith(prefix) && /^[1-9]\d*$/.test(url.slice(prefix.length));
}

function commentKey(comment: Comment): string {
  return `${comment.createdAt}\u0000${comment.author?.login ?? ""}\u0000${comment.body}`;
}

function hasVerifiedPrBodyCorrection(
  after: readonly Comment[],
  prior: ReadonlySet<string>,
  context: DurableDispositionContext,
  correctionUrl: string,
  priorVerdictUrl: string,
): boolean {
  if (!prCommentUrl(context, correctionUrl) || !prCommentUrl(context, priorVerdictUrl)) return false;
  const verdictComment = after.find((comment) => comment.url === priorVerdictUrl);
  if (!verdictComment || !verdictComment.author?.login) return false;
  const parsedVerdict = parseGateBody(verdictComment.body, verdictComment.createdAt, { pullRequestNumber: context.pullRequestNumber });
  if (!parsedVerdict || parsedVerdict.verdict !== "needs-fix" || parsedVerdict.headSha !== context.headSha) return false;
  let expectedIdentity: string;
  try {
    expectedIdentity = identityKey(verdictRecordIdentity(verdictComment, context.headSha));
  } catch {
    return false;
  }
  const correction = after.find((comment) =>
    comment.url === correctionUrl &&
    !prior.has(commentKey(comment)) &&
    comment.author?.login?.toLowerCase() === context.authorLogin.toLowerCase());
  if (!correction) return false;

  const lines = correction.body.replace(/\r\n/g, "\n").split("\n");
  const marker = lines[0]?.match(/^<!-- review-gate-body-correction:([0-9a-f]{40}):([0-9a-f]{64}):([0-9a-f]{64}):([0-9a-f]{64}) -->$/);
  if (!marker) return false;
  const [, markerHead, markerIdentity, beforeHash, afterHash] = marker;
  if (markerHead !== context.headSha || markerIdentity !== expectedIdentity || beforeHash === afterHash) return false;
  const exactLine = (line: string) => lines.filter((candidate) => candidate === line).length === 1;
  if (!exactLine("## Verified Review Gate PR-body correction") ||
    !exactLine(`- Prior trusted verdict: ${priorVerdictUrl}`) ||
    !exactLine(`- Reviewed head: ${context.headSha}`) ||
    !exactLine(`- Previous PR body SHA-256: ${beforeHash}`) ||
    !exactLine(`- Corrected PR body SHA-256: ${afterHash}`) ||
    !exactLine(`- Record author: ${context.authorLogin.toLowerCase()}`) ||
    !exactLine("- Exact changed lines are HTML-escaped below.")) return false;
  const diffStart = lines.indexOf("- Exact changed lines are HTML-escaped below.");
  const diff = lines.slice(diffStart + 1).join("\n");
  return diff.includes("Before PR body:") && diff.includes("After PR body:");
}

function hasNewDurableDisposition(
  before: readonly Comment[],
  after: readonly Comment[],
  context: DurableDispositionContext,
): boolean {
  const prior = new Set(before.map((comment) => `${comment.createdAt}\u0000${comment.author?.login ?? ""}\u0000${comment.body}`));
  if (context.blockingFindings.length === 0) return false;

  return after.some((comment) => {
    const key = `${comment.createdAt}\u0000${comment.author?.login ?? ""}\u0000${comment.body}`;
    if (prior.has(key) || comment.author?.login.toLowerCase() !== context.authorLogin.toLowerCase() ||
      !/^[0-9a-f]{40}$/.test(context.resultingHeadSha)) return false;

    const lines = comment.body.split(/\r?\n/);
    const prLines = lines.filter((line) => /^PR: /.test(line));
    const shaLines = lines.filter((line) => /^head SHA \(before → after\): /.test(line));
    const nextActionLines = lines.filter((line) => /^Next action:/.test(line));
    const prValid = prLines.length === 1 && prLines[0] === `PR: ${context.repository}#${context.pullRequestNumber}`;
    const shaValid = shaLines.length === 1 && new RegExp(`^head SHA \\(before → after\\): ${context.headSha} → ${context.resultingHeadSha}$`).test(shaLines[0]);
    const nextActionValid = nextActionLines.length === 1 && /^Next action:\s*\S/.test(nextActionLines[0]);
    if (!prValid || !lines.includes("Disposition ledger:") || !shaValid || !nextActionValid) return false;
    const ledgerStart = lines.indexOf("Disposition ledger:");
    const nextActionIndex = lines.indexOf(nextActionLines[0]);
    const shaIndex = lines.indexOf(shaLines[0]);
    const prIndex = lines.indexOf(prLines[0]);
    const ledgerBoundary = Math.min(...[prIndex, shaIndex, nextActionIndex].filter((index) => index > ledgerStart));
    const ledgerLines = lines.slice(ledgerStart + 1, ledgerBoundary).filter((line) => line.trim());
    if (prIndex !== 0 || shaIndex <= prIndex || shaIndex >= ledgerStart || ledgerBoundary === Infinity || ledgerLines.length === 0) return false;

    const ledgerRows = ledgerLines.map((line) => {
      const match = line.match(/^\s*(.*?)\s*\| ([^|]+) \| finding: ([^|]+) \| severity: ([^|]+) \| disposition: (fix-now|follow-up-issue|defer|reject|needs-human) \| reasoning: ([^|]+) \| (.+?)\s*$/);
      if (!match || !validLedgerSource(match[1].trim()) || !match[2].trim() || !match[3].trim() || !match[4].trim() || !match[6].trim()) return null;
      const outcome = parseLedgerOutcome(match[7]);
      if (!outcome) return null;
      return {
        source: match[1].trim(),
        area: match[2].trim().split(/,\s*/),
        finding: normalizeLedgerText(match[3]),
        severity: normalizeLedgerText(match[4]).toLowerCase(),
        disposition: match[5],
        outcome,
      };
    });
    if (ledgerRows.some((row) => row === null)) return false;
    const unmatchedRows = ledgerRows.filter((row): row is NonNullable<typeof row> => row !== null);

    return context.blockingFindings.every((finding) => {
      const rowIndex = unmatchedRows.findIndex((row) => finding.targets.length > 0 &&
        finding.targets.every((target) => row.area.includes(target)) &&
        row.severity === normalizeLedgerText(finding.severity).toLowerCase() &&
        row.finding === normalizeLedgerText(finding.finding));
      if (rowIndex < 0) return false;
      const [row] = unmatchedRows.splice(rowIndex, 1);
      if (row.disposition !== "fix-now") return true;
      if (row.outcome.kind === "done-sha") {
        return row.outcome.sha === context.resultingHeadSha &&
          row.outcome.sha !== context.headSha &&
          finding.targets.every((target) => context.changedFilesSinceHead.includes(target));
      }
      if (row.outcome.kind === "pr-body" && finding.targets.length === 1 && finding.targets[0] === "PR body") {
        if (row.outcome.url !== null) {
          const priorVerdictUrl = gateVerdictUrl(row.source);
          return priorVerdictUrl !== null && hasVerifiedPrBodyCorrection(after, prior, context, row.outcome.url, priorVerdictUrl);
        }
        return context.resultingHeadSha !== context.headSha;
      }
      return false;
    });
  });
}

function normalizeLedgerText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").replace(/`/g, "");
}

function evaluateFixPassCompletion(input: CompletionInput): CompletionDecision {
  if (input.exitCode !== 0) return { kind: "failed", reason: "worker-failed" };
  if (!input.verifiedPrProgress && !input.durableDispositionRecorded) {
    return { kind: "failed", reason: "no-progress" };
  }
  return { kind: "completed" };
}

export { countCorrectiveRounds, evaluateFixPassCompletion, evaluateReviewGateEligibility, hasNewDurableDisposition, recordFailedAttempt, retryDelayMs };
