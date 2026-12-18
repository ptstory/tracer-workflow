import { latestConformingGateVerdict, parseGateBody, parseGateComment, parseGateReviewMetadata, type Comment, type GateComment, type ReviewFinding, type Verdict } from "./verdict";
import { identityKey, verdictRecordIdentity } from "./review-record-identity";
import { escapeLedgerCell, splitLedgerRow } from "./ledger-cell";
import { verifyPrBodyCorrectionRecord } from "./pr-body-correction-record";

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
  // Identity of the trusted verdict this attempt was dispatched for. A completed attempt only
  // suppresses that same verdict; a newer verdict at the same head dispatches again.
  verdictKey?: string;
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
  // The trusted verdict comment the fix pass was dispatched for. A PR-body correction
  // record is only accepted when it cites exactly this verdict.
  selectedVerdict?: Comment;
  trustedReviewerLogins?: readonly string[];
  // The live PR body read after the fix pass; the record's corrected snapshot must match it.
  prBody?: string | null;
  // PR body captured by the dispatcher before the fix pass ran; a same-head PR-body
  // correction is only credited against this independent snapshot.
  prBodyBefore?: string | null;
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

function gateVerdictKey(verdict: GateComment): string {
  return JSON.stringify([verdict.headSha.toLowerCase(), verdict.commentedAt, verdict.reviewRound, verdict.verdict]);
}

function freshAttempt(headSha: string, now: number, verdictKey: string): AttemptState {
  return { headSha, status: "in-progress", attempts: 1, lastAttemptAt: now, nextRetryAt: null, verdictKey };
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

function nextAttempt(previous: AttemptState, headSha: string, now: number, verdictKey: string): AttemptState {
  if (previous.headSha !== headSha) return freshAttempt(headSha, now, verdictKey);
  return {
    headSha,
    status: "in-progress",
    attempts: previous.attempts + 1,
    lastAttemptAt: now,
    nextRetryAt: null,
    verdictKey,
  };
}

function attemptDecision(input: EligibilityInput, verdict: GateComment): EligibilityDecision {
  const existing = input.priorAttempt;
  const verdictKey = gateVerdictKey(verdict);
  if (!existing || existing.headSha !== input.currentHeadSha) {
    return { kind: "dispatch", verdict, attempt: freshAttempt(input.currentHeadSha, input.now, verdictKey) };
  }
  if (existing.status === "completed") {
    // A completed attempt with no recorded verdict identity predates verdict binding; it fails
    // closed as already-completed rather than risk repeating the verdict it handled.
    if (existing.verdictKey === undefined || existing.verdictKey === verdictKey) {
      return { kind: "stop", reason: "already-completed", verdict };
    }
    return { kind: "dispatch", verdict, attempt: freshAttempt(input.currentHeadSha, input.now, verdictKey) };
  }
  if (existing.status === "escalated" || existing.attempts >= MAX_ATTEMPTS) {
    return { kind: "stop", reason: "attempt-limit", verdict };
  }
  if (existing.status === "failed") {
    if (input.now < (existing.nextRetryAt ?? 0)) return { kind: "stop", reason: "retry-not-due", verdict };
    return { kind: "dispatch", verdict, attempt: nextAttempt(existing, input.currentHeadSha, input.now, verdictKey) };
  }
  if (input.now < existing.lastAttemptAt + (input.staleInProgressTimeoutMs ?? STALE_IN_PROGRESS_TIMEOUT_MS)) {
    return { kind: "stop", reason: "attempt-in-progress", verdict };
  }
  return { kind: "dispatch", verdict, attempt: nextAttempt(existing, input.currentHeadSha, input.now, verdictKey) };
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

function isTrustedLogin(login: string | undefined, trusted: readonly string[]): boolean {
  const normalized = login?.trim().toLowerCase();
  return !!normalized && trusted.some((candidate) => candidate.trim().toLowerCase() === normalized);
}

function hasVerifiedPrBodyCorrection(
  after: readonly Comment[],
  prior: ReadonlySet<string>,
  context: DurableDispositionContext,
  correctionUrl: string,
  priorVerdictUrl: string,
): boolean {
  const selected = context.selectedVerdict;
  const trusted = (context.trustedReviewerLogins ?? []).filter((login) => login.trim());
  if (!selected?.url || trusted.length === 0 || typeof context.prBody !== "string" || typeof context.prBodyBefore !== "string") return false;
  if (!prCommentUrl(context, correctionUrl) || !prCommentUrl(context, priorVerdictUrl)) return false;
  // The ledger must cite the verdict this pass was dispatched for, and that verdict must be trusted.
  if (selected.url !== priorVerdictUrl || !isTrustedLogin(selected.author?.login, trusted)) return false;
  const parsedVerdict = parseGateBody(selected.body, selected.createdAt, { pullRequestNumber: context.pullRequestNumber });
  if (!parsedVerdict || parsedVerdict.verdict !== "needs-fix" || parsedVerdict.headSha !== context.headSha) return false;
  // A same-head correction can only clear a verdict whose sole blocker is the PR body.
  const blockingTargets = parseGateReviewMetadata(selected.body)?.blockingTargets;
  if (blockingTargets?.length !== 1 || blockingTargets[0] !== "PR body" || context.resultingHeadSha !== context.headSha) return false;
  let expectedIdentity: string;
  try {
    expectedIdentity = identityKey(verdictRecordIdentity(selected, context.headSha));
  } catch {
    return false;
  }
  // The comment at that permalink after the run must still be the same verdict, and no newer
  // trusted verdict may have superseded it.
  const postedVerdict = after.find((comment) => comment.url === priorVerdictUrl);
  if (!postedVerdict) return false;
  try {
    if (identityKey(verdictRecordIdentity(postedVerdict, context.headSha)) !== expectedIdentity) return false;
  } catch {
    return false;
  }
  const trustedAfter = after.filter((comment) => isTrustedLogin(comment.author?.login, trusted));
  const latest = latestConformingGateVerdict(trustedAfter, { pullRequestNumber: context.pullRequestNumber, trustedReviewerLogins: trusted });
  if (latest?.source.url !== priorVerdictUrl) return false;

  const correction = after.find((comment) =>
    comment.url === correctionUrl &&
    !prior.has(commentKey(comment)) &&
    comment.author?.login?.toLowerCase() === context.authorLogin.toLowerCase());
  if (!correction) return false;
  return verifyPrBodyCorrectionRecord(correction.body, {
    headSha: context.headSha,
    verdictIdentity: expectedIdentity,
    verdictUrl: priorVerdictUrl,
    actor: context.authorLogin.toLowerCase(),
    liveBody: context.prBody,
    actualBeforeBody: context.prBodyBefore,
  });
}

const LEDGER_DISPOSITIONS = ["fix-now", "follow-up-issue", "defer", "reject", "needs-human"] as const;
type LedgerDisposition = typeof LEDGER_DISPOSITIONS[number];

type DispositionLedgerRow = {
  source: string;
  targets: readonly string[];
  finding: string;
  severity: string;
  disposition: LedgerDisposition;
  reasoning: string;
  outcome: string;
};

function labeledCell(cell: string, label: string): string | null {
  const match = cell.match(new RegExp(`^${label}: ([\\s\\S]*\\S[\\s\\S]*)$`));
  return match ? match[1].trim() : null;
}

// Writer for one disposition-ledger row. Every cell goes through the shared ledger-cell escape,
// so a finding such as "a || b" reads back as written and still matches its gate finding.
function formatDispositionLedgerRow(row: DispositionLedgerRow): string {
  return [
    escapeLedgerCell(row.source),
    row.targets.map(escapeLedgerCell).join(", "),
    `finding: ${escapeLedgerCell(row.finding)}`,
    `severity: ${escapeLedgerCell(row.severity)}`,
    `disposition: ${row.disposition}`,
    `reasoning: ${escapeLedgerCell(row.reasoning)}`,
    escapeLedgerCell(row.outcome),
  ].join(" | ");
}

// Parser for one disposition-ledger row: splits on unescaped pipes only, so the matcher compares
// the unescaped finding text against the gate's finding text.
function parseDispositionLedgerRow(line: string) {
  const cells = splitLedgerRow(line);
  if (cells.length !== 7) return null;
  const [source, areaCell, findingCell, severityCell, dispositionCell, reasoningCell, outcomeCell] = cells;
  const finding = labeledCell(findingCell, "finding");
  const severity = labeledCell(severityCell, "severity");
  const disposition = labeledCell(dispositionCell, "disposition");
  const reasoning = labeledCell(reasoningCell, "reasoning");
  if (!validLedgerSource(source) || !areaCell || finding === null || severity === null || reasoning === null) return null;
  if (!LEDGER_DISPOSITIONS.includes(disposition as LedgerDisposition)) return null;
  const outcome = parseLedgerOutcome(outcomeCell);
  if (!outcome) return null;
  return {
    source,
    area: areaCell.split(/,\s*/),
    finding: normalizeLedgerText(finding),
    severity: normalizeLedgerText(severity).toLowerCase(),
    disposition: disposition as LedgerDisposition,
    outcome,
  };
}

// Top-level sections that follow the Disposition ledger in the documented handoff.
const HANDOFF_SECTION_AFTER_LEDGER = /^(?:Local evidence\b.*:|Check-run gate\b.*:|Follow-up issues created:|Readiness:|Next action:)/;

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
    // The ledger ends at the next top-level section of the documented handoff
    // (skills/from-pr-review/references/handoff-shape.md), not only at Next action.
    const sectionIndex = lines.findIndex((line, index) => index > ledgerStart && HANDOFF_SECTION_AFTER_LEDGER.test(line));
    const ledgerBoundary = Math.min(...[prIndex, shaIndex, nextActionIndex, sectionIndex].filter((index) => index > ledgerStart));
    const ledgerLines = lines.slice(ledgerStart + 1, ledgerBoundary).filter((line) => line.trim());
    if (prIndex !== 0 || shaIndex <= prIndex || shaIndex >= ledgerStart || nextActionIndex <= ledgerStart ||
      ledgerBoundary === Infinity || ledgerLines.length === 0) return false;

    const ledgerRows = ledgerLines.map(parseDispositionLedgerRow);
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

export type { DispositionLedgerRow };
export { countCorrectiveRounds, evaluateFixPassCompletion, evaluateReviewGateEligibility, formatDispositionLedgerRow, gateVerdictKey, hasNewDurableDisposition, recordFailedAttempt, retryDelayMs };
