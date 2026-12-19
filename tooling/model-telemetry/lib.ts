import {
  parseGateBody,
  parseGateReviewMetadata,
  reviewerLogins,
  type Verdict,
} from "../lib/verdict";

export type IdentityObservation =
  | { status: "known"; value: string }
  | { status: "unknown" }
  | { status: "mixed"; values: string[] };

// A session is an implementer unless it was marked as a reviewer. Records and
// markers written before roles existed carry no role and read as implementers.
export type SessionRole = "implementer" | "reviewer";

export const SESSION_ROLES: readonly SessionRole[] = ["implementer", "reviewer"];

export function isSessionRole(value: unknown): value is SessionRole {
  return typeof value === "string" && (SESSION_ROLES as readonly string[]).includes(value);
}

export type SessionMarker = {
  version: 1;
  sessionId: string;
  cwd: string;
  projectDir: string | null;
  configuredModel: string | null;
  firstSeenAt: string;
  repo: string | null;
  branch: string | null;
  headSha: string | null;
  // Written only when the session was marked with a role.
  role?: SessionRole;
};

export type CrushSession = {
  meta?: {
    cost?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    skills?: { name?: string }[];
    reasoning_effort?: string;
    success?: boolean;
  };
  messages?: Array<{
    role?: string;
    created?: string;
    model?: string;
    provider?: string;
    reasoning_effort?: string;
    parts?: Array<{ type?: string; name?: string }>;
  }>;
};

export type SessionMetrics = {
  observedModel: IdentityObservation;
  observedProvider: IdentityObservation;
  observedReasoningEffort: IdentityObservation;
  assistantMessages: number;
  toolCalls: number;
  subagentCalls: number;
  firstAt: string | null;
  lastAt: string | null;
  wallSeconds: number | null;
  contextPromptTokens: number | null;
  lastStepCompletionTokens: number | null;
  contextTotalTokens: number | null;
  recordedCost: number | null;
  successful: boolean | null;
  skills: string[];
};

export type Harness = "crush" | "opencode" | "codex";

export type AttemptRecord = SessionMarker &
  SessionMetrics & {
    harness: Harness;
    harnessVersion: string | null;
    // Present only on reviewer records, which live in review-sessions.jsonl.
    role?: "reviewer";
    // Launch options given when a reviewer was marked (Codex logs do not name
    // the model). Absent when not given.
    configuredProvider?: string | null;
    configuredEffort?: string | null;
    // Codex reviewer records only: the marker that names the saved log.
    codexMarkerId?: string;
    // OpenCode only: whether the session's checkout was a linked worktree when
    // first observed. null when not observed. Absent on Crush records.
    linkedWorktree?: boolean | null;
    parentSessionId: string | null;
    activeSeconds: number | null;
    toolErrors: number;
    compactionCount: number;
    operatorMessages: number | null;
    cumulativeInputTokens: number | null;
    cumulativeOutputTokens: number | null;
    cumulativeReasoningTokens: number | null;
    cumulativeCacheReadTokens: number | null;
    cumulativeCacheWriteTokens: number | null;
    capturedAt: string;
    prNumber: number | null;
    issueNumbers: number[];
    reopenedIssueNumbers: number[];
    correctivePullRequestNumbers: string[];
    issueStates: Record<string, string>;
    prState: string | null;
    prMergedAt: string | null;
  };

export type AttemptSessionSummary = {
  total: number;
  withoutLinkedPr: number;
  byHarness: Record<string, number>;
  efforts: Record<string, number>;
};

export function isReviewerSession(attempt: Pick<AttemptRecord, "role">): boolean {
  return attempt.role === "reviewer";
}

// A subagent (child) session: recorded with its own metadata, but never an
// owner of a verdict or a repair/escalation transition.
export function isSubagentSession(attempt: Pick<AttemptRecord, "parentSessionId">): boolean {
  return typeof attempt.parentSessionId === "string" && attempt.parentSessionId !== "";
}

function implementerAttempts(attempts: AttemptRecord[]): AttemptRecord[] {
  return attempts.filter((attempt) => !isReviewerSession(attempt));
}

export function summarizeAttemptSessions(allAttempts: AttemptRecord[]): AttemptSessionSummary {
  const attempts = implementerAttempts(allAttempts);
  const byHarness: Record<string, number> = {};
  const efforts: Record<string, number> = {};
  let withoutLinkedPr = 0;
  for (const attempt of attempts) {
    const harness = attempt.harness ?? "crush";
    byHarness[harness] = (byHarness[harness] ?? 0) + 1;
    if (!attempt.repo || attempt.prNumber === null) withoutLinkedPr++;
    const effort = attempt.observedReasoningEffort;
    const key = effort.status === "known" ? effort.value : effort.status;
    efforts[key] = (efforts[key] ?? 0) + 1;
  }
  return { total: attempts.length, withoutLinkedPr, byHarness, efforts };
}

export function allowlistedSessionFields(session: CrushSession, configuredModel: string | null): SessionMetrics & { configuredModel: string | null } {
  return summarizeSession(session, configuredModel);
}

export type ReviewerIdentity = {
  provider: string;
  model: string;
  effort: string;
  surface: string;
};

export const UNKNOWN_REVIEWER: ReviewerIdentity = Object.freeze({
  provider: "unknown",
  model: "unknown",
  effort: "unknown",
  surface: "unknown",
});

export type ReviewEvent = {
  repo: string;
  prNumber: number;
  verdict: Verdict;
  headSha: string;
  reviewRound: number;
  reviewedFiles: number;
  blockingSet: string[];
  blockingFindingCount: number;
  blockingFindingsComplete: boolean;
  rebaseline: boolean;
  commentedAt: string;
  reviewer: ReviewerIdentity;
};

export type LinkedAttempt = AttemptRecord & {
  phase: "initial" | "continuation" | "repair" | "escalation" | "uncertain";
  review: ReviewEvent | null;
};

export type TaskLifecycle = {
  repo: string;
  prNumber: number;
  issueNumbers: number[];
  reopenedIssueNumbers: number[];
  correctivePullRequestNumbers: string[];
  attempts: LinkedAttempt[];
  reviews: ReviewEvent[];
  gateAccepted: boolean;
  merged: boolean;
  unsuccessfulSessions: number;
  repairAttempts: number;
  escalated: boolean;
  reviewRounds: number;
  finalContextTokens: number | null;
  wallSeconds: number;
  totalRecordedCost: number | null;
  prState: string | null;
  prMergedAt: string | null;
};

export type UnsuccessfulSessionSummary = { total: number; unlinked: number };

export type AllowanceObservation = {
  version: 1;
  observedAt: string;
  value: number;
  unit: string;
  periodStart: string;
  periodEnd: string | null;
  resetBoundaryAt: string;
  batchId: string;
  contaminated: boolean;
  attribution: "unattributable";
};

export function trustedReviewerLogins(): Set<string> {
  return reviewerLogins();
}

export function identityObservation(values: Iterable<string>): IdentityObservation {
  const observed = [...new Set([...values].filter(Boolean))].sort();
  if (observed.length === 0) return { status: "unknown" };
  if (observed.length > 1) return { status: "mixed", values: observed };
  return { status: "known", value: observed[0] };
}

export function normalizeGitHubRemote(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const trimmed = remote.trim().replace(/\.git$/, "");
  const ssh = trimmed.match(/^git@github\.com:([^/]+\/[^/]+)$/);
  if (ssh) return ssh[1];
  const https = trimmed.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)$/);
  if (https) return https[1];
  const sshUrl = trimmed.match(/^ssh:\/\/git@github\.com\/([^/]+\/[^/]+)$/);
  return sshUrl ? sshUrl[1] : null;
}

export function summarizeSession(
  session: CrushSession,
  configuredModel: string | null = null,
): SessionMetrics & { configuredModel: string | null } {
  const messages = session.messages ?? [];
  const models = new Set<string>();
  const providers = new Set<string>();
  const reasoning = new Set<string>();
  let assistantMessages = 0;
  let toolCalls = 0;
  let subagentCalls = 0;
  const times: number[] = [];

  for (const message of messages) {
    if (typeof message.created === "string") {
      const parsed = Date.parse(message.created);
      if (!Number.isNaN(parsed)) times.push(parsed);
    }
    if (message.role !== "assistant") continue;
    assistantMessages++;
    if (message.model) models.add(message.model);
    if (message.provider) providers.add(message.provider);
    if (message.reasoning_effort) reasoning.add(message.reasoning_effort);
    for (const part of message.parts ?? []) {
      if (part.type !== "tool_call") continue;
      toolCalls++;
      if (part.name === "agent") subagentCalls++;
    }
  }
  if (session.meta?.reasoning_effort) reasoning.add(session.meta.reasoning_effort);
  times.sort((a, b) => a - b);

  const contextPromptTokens = typeof session.meta?.prompt_tokens === "number" ? session.meta.prompt_tokens : null;
  const lastStepCompletionTokens = typeof session.meta?.completion_tokens === "number" ? session.meta.completion_tokens : null;
  const contextTotalTokens = typeof session.meta?.total_tokens === "number"
    ? session.meta.total_tokens
    : contextPromptTokens !== null && lastStepCompletionTokens !== null
      ? contextPromptTokens + lastStepCompletionTokens
      : null;

  return {
    configuredModel,
    observedModel: identityObservation(models),
    observedProvider: identityObservation(providers),
    observedReasoningEffort: identityObservation(reasoning),
    assistantMessages,
    toolCalls,
    subagentCalls,
    firstAt: times.length ? new Date(times[0]).toISOString() : null,
    lastAt: times.length ? new Date(times[times.length - 1]).toISOString() : null,
    wallSeconds: times.length > 1 ? Math.round((times[times.length - 1] - times[0]) / 1000) : null,
    contextPromptTokens,
    lastStepCompletionTokens,
    contextTotalTokens,
    recordedCost: typeof session.meta?.cost === "number" ? session.meta.cost : null,
    successful: typeof session.meta?.success === "boolean" ? session.meta.success : null,
    skills: (session.meta?.skills ?? []).map((skill) => skill.name ?? "").filter(Boolean).sort(),
  };
}

type RawComment = {
  author?: { login?: string | null } | null;
  body?: string;
  createdAt?: string;
};

// OPERATOR.md asks each verdict to carry, below the header fields, one line of
// the form `reviewer: <provider> | <model> | <effort> | <surface>`. Only a line
// before the first `### ` section counts, so a quoted line inside findings is
// ignored. A missing line, more than one line, or a line without exactly four
// non-empty parts reports every part as unknown. Nothing else from the body is
// kept.
export function parseReviewerLine(body: string): ReviewerIdentity {
  const firstSection = body.search(/^### /m);
  const header = firstSection < 0 ? body : body.slice(0, firstSection);
  const lines = [...header.matchAll(/^reviewer:[ \t]*(.*?)[ \t]*$/gm)];
  if (lines.length !== 1) return { ...UNKNOWN_REVIEWER };
  const parts = lines[0][1].split("|").map((part) => part.trim());
  if (parts.length !== 4 || parts.some((part) => part === "")) return { ...UNKNOWN_REVIEWER };
  const [provider, model, effort, surface] = parts;
  return { provider, model, effort, surface };
}

// Review rows written before reviewer identity existed read as unknown.
export function normalizeReviewEvent(event: ReviewEvent): ReviewEvent {
  const reviewer = (event as Partial<ReviewEvent>).reviewer;
  return {
    ...event,
    reviewer: reviewer
      ? {
          provider: reviewer.provider || "unknown",
          model: reviewer.model || "unknown",
          effort: reviewer.effort || "unknown",
          surface: reviewer.surface || "unknown",
        }
      : { ...UNKNOWN_REVIEWER },
  };
}

export function reviewEvents(
  repo: string,
  prNumber: number,
  comments: RawComment[],
  trustedReviewers: Set<string>,
): ReviewEvent[] {
  const events: ReviewEvent[] = [];
  for (const comment of comments) {
    const login = comment.author?.login?.toLowerCase();
    const body = comment.body ?? "";
    if (!login || !trustedReviewers.has(login) || !body.startsWith("## review-gate:")) continue;
    if (!comment.createdAt) continue;
    const parsed = parseGateBody(body, comment.createdAt, { pullRequestNumber: prNumber });
    const metadata = parseGateReviewMetadata(body);
    if (!parsed || !metadata) continue;

    events.push({
      repo,
      prNumber,
      verdict: parsed.verdict,
      headSha: parsed.headSha,
      reviewRound: parsed.reviewRound,
      reviewedFiles: parsed.reviewedFiles,
      blockingSet: metadata.blockingTargets ?? [],
      blockingFindingCount: metadata.blockingFindings.length,
      blockingFindingsComplete: metadata.blockingFindingsComplete,
      rebaseline: metadata.rebaseline,
      commentedAt: comment.createdAt,
      reviewer: parseReviewerLine(body),
    });
  }
  return events.sort((a, b) => a.commentedAt.localeCompare(b.commentedAt));
}

function attemptTime(attempt: AttemptRecord): string {
  return attempt.firstAt ?? attempt.firstSeenAt;
}

function attemptEnd(attempt: AttemptRecord): string {
  return attempt.lastAt ?? attempt.firstAt ?? attempt.firstSeenAt;
}

function modelTransition(previous: AttemptRecord[], current: AttemptRecord): "same" | "changed" | "unknown" {
  const prior = previous.at(-1);
  if (!prior || prior.observedModel.status !== "known" || current.observedModel.status !== "known") return "unknown";
  return prior.observedModel.value === current.observedModel.value ? "same" : "changed";
}

export function unsuccessfulSessionSummary(attempts: AttemptRecord[]): UnsuccessfulSessionSummary {
  const unsuccessful = implementerAttempts(attempts).filter((attempt) => attempt.successful === false);
  return {
    total: unsuccessful.length,
    unlinked: unsuccessful.filter((attempt) => !attempt.repo || attempt.prNumber === null).length,
  };
}

export function buildTaskLifecycle(
  attempts: AttemptRecord[],
  reviews: ReviewEvent[],
): TaskLifecycle[] {
  const grouped = new Map<string, AttemptRecord[]>();
  // Reviewer sessions are never attempts: they are not repairs or escalations,
  // and their cost and wall time are not part of the implementation lifecycle.
  for (const attempt of implementerAttempts(attempts)) {
    if (!attempt.repo || attempt.prNumber === null) continue;
    const key = `${attempt.repo}#${attempt.prNumber}`;
    const list = grouped.get(key) ?? [];
    list.push(attempt);
    grouped.set(key, list);
  }

  const lifecycles: TaskLifecycle[] = [];
  for (const [key, taskAttempts] of grouped) {
    taskAttempts.sort((a, b) => attemptTime(a).localeCompare(attemptTime(b)));
    const [repo, prText] = key.split("#");
    const prNumber = Number(prText);
    const taskReviews = reviews
      .filter((review) => review.repo === repo && review.prNumber === prNumber)
      .sort((a, b) => a.commentedAt.localeCompare(b.commentedAt));
    const primaryAttempts = taskAttempts.filter(
      (attempt) => attempt.parentSessionId === null || attempt.parentSessionId === undefined || attempt.parentSessionId === "",
    );
    const primaryIndex = new Map<AttemptRecord, number>();
    primaryAttempts.forEach((attempt, index) => primaryIndex.set(attempt, index));
    const linked: LinkedAttempt[] = taskAttempts.map((attempt) => {
      const index = primaryIndex.get(attempt);
      if (index === undefined) {
        return { ...attempt, phase: "continuation", review: null };
      }
      const start = attemptTime(attempt);
      const prior = primaryAttempts.slice(0, index);
      const priorReview = [...taskReviews]
        .filter((candidate) => candidate.commentedAt < start)
        .at(-1) ?? null;
      let phase: LinkedAttempt["phase"];
      if (index === 0) phase = "initial";
      else if (priorReview?.verdict === "needs-fix") {
        const transition = modelTransition(prior, attempt);
        phase = transition === "changed" ? "escalation" : transition === "same" ? "repair" : "uncertain";
      } else phase = "continuation";

      const nextAttemptAt = primaryAttempts[index + 1] ? attemptTime(primaryAttempts[index + 1]) : null;
      const review = taskReviews.find(
        (candidate) => candidate.commentedAt >= attemptEnd(attempt) &&
          (nextAttemptAt === null || candidate.commentedAt < nextAttemptAt),
      ) ?? null;
      return { ...attempt, phase, review };
    });

    const successfulCosts = taskAttempts
      .map((attempt) => attempt.recordedCost)
      .filter((cost): cost is number => cost !== null);
    const mergedAttempt = [...taskAttempts].reverse().find((attempt) => attempt.prState !== null);
    lifecycles.push({
      repo,
      prNumber,
      issueNumbers: [...new Set(taskAttempts.flatMap((attempt) => attempt.issueNumbers))].sort((a, b) => a - b),
      reopenedIssueNumbers: [...new Set(taskAttempts.flatMap((attempt) => attempt.reopenedIssueNumbers))].sort((a, b) => a - b),
      correctivePullRequestNumbers: [...new Set(taskAttempts.flatMap((attempt) => attempt.correctivePullRequestNumbers))].sort(),
      attempts: linked,
      reviews: taskReviews,
      gateAccepted: taskReviews.some((review) => review.verdict === "merge-candidate"),
      merged: taskAttempts.some((attempt) => attempt.prMergedAt !== null),
      unsuccessfulSessions: taskAttempts.filter((attempt) => attempt.successful === false).length,
      repairAttempts: linked.filter((attempt) => attempt.phase === "repair").length,
      escalated: linked.some((attempt) => attempt.phase === "escalation"),
      reviewRounds: taskReviews.length,
      finalContextTokens: taskAttempts.at(-1)?.contextTotalTokens ?? null,
      wallSeconds: taskAttempts.reduce((sum, attempt) => sum + (attempt.wallSeconds ?? 0), 0),
      totalRecordedCost: successfulCosts.length ? successfulCosts.reduce((sum, cost) => sum + cost, 0) : null,
      prState: mergedAttempt?.prState ?? null,
      prMergedAt: taskAttempts.find((attempt) => attempt.prMergedAt !== null)?.prMergedAt ?? null,
    });
  }

  return lifecycles.sort((a, b) => a.repo.localeCompare(b.repo) || a.prNumber - b.prNumber);
}

// A verdict posted more than this long after a reviewer session's last
// recorded activity is not treated as that session's verdict.
export const REVIEW_JOIN_GRACE_SECONDS = 15 * 60;
// Local session clocks and GitHub comment times can disagree slightly.
export const REVIEW_JOIN_CLOCK_SKEW_SECONDS = 60;

export type JoinedReview = { review: ReviewEvent; session: AttemptRecord | null };

function sessionStart(session: AttemptRecord): number {
  return Date.parse(session.firstAt ?? session.firstSeenAt);
}

function sessionEnd(session: AttemptRecord): number {
  return Date.parse(session.lastAt ?? session.firstAt ?? session.firstSeenAt);
}

function reviewMatchesSession(review: ReviewEvent, session: AttemptRecord): boolean {
  if (!isReviewerSession(session) || isSubagentSession(session) || !session.repo || session.prNumber === null || !session.headSha) return false;
  if (session.repo.toLowerCase() !== review.repo.toLowerCase() || session.prNumber !== review.prNumber) return false;
  if (session.headSha.toLowerCase() !== review.headSha.toLowerCase()) return false;
  const at = Date.parse(review.commentedAt);
  const start = sessionStart(session);
  const end = sessionEnd(session);
  if (![at, start, end].every(Number.isFinite)) return false;
  return at >= start - REVIEW_JOIN_CLOCK_SKEW_SECONDS * 1000 && at <= end + REVIEW_JOIN_GRACE_SECONDS * 1000;
}

// A verdict is joined to a reviewer session only when the session is the one
// top-level reviewer session for that repository, PR and head SHA whose time
// window holds the verdict, and the verdict is the one such verdict for that
// session. Subagent sessions stay in the reviewer ledger but never own a
// verdict. Any other case leaves both unlinked rather than guessing.
export function joinReviewSessions(reviews: ReviewEvent[], sessions: AttemptRecord[]): JoinedReview[] {
  const reviewers = sessions.filter(isReviewerSession);
  const candidates = reviews.map((review) => reviewers.filter((session) => reviewMatchesSession(review, session)));
  const matchesPerSession = new Map<AttemptRecord, number>();
  for (const list of candidates) {
    for (const session of list) matchesPerSession.set(session, (matchesPerSession.get(session) ?? 0) + 1);
  }
  return reviews.map((review, index) => {
    const list = candidates[index];
    const session = list.length === 1 && matchesPerSession.get(list[0]) === 1 ? list[0] : null;
    return { review, session };
  });
}

export type ReviewerReportRow = {
  provider: string;
  model: string;
  effort: string;
  reviews: number;
  verdicts: Record<string, number>;
  linkedSessions: number;
  recordedCost: number | null;
  costKnownReviews: number;
  wallSeconds: number | null;
};

function knownValue(observation: IdentityObservation | undefined): string | null {
  return observation?.status === "known" ? observation.value : null;
}

// The verdict's own reviewer line comes first. A part it leaves unknown is
// taken from the linked session: what the session recorded, then the launch
// options it was marked with. Without a linked session it stays unknown.
function reviewerIdentity(review: ReviewEvent, session: AttemptRecord | null): Pick<ReviewerReportRow, "provider" | "model" | "effort"> {
  const line = normalizeReviewEvent(review).reviewer;
  const pick = (fromLine: string, observed: string | null, configured: string | null | undefined): string =>
    fromLine !== "unknown" ? fromLine : observed ?? configured ?? "unknown";
  return {
    provider: pick(line.provider, knownValue(session?.observedProvider), session?.configuredProvider),
    model: pick(line.model, knownValue(session?.observedModel), session?.configuredModel),
    effort: pick(line.effort, knownValue(session?.observedReasoningEffort), session?.configuredEffort),
  };
}

export function summarizeReviewsByReviewer(reviews: ReviewEvent[], sessions: AttemptRecord[]): ReviewerReportRow[] {
  const rows = new Map<string, ReviewerReportRow & { costs: number[]; walls: number[] }>();
  for (const { review, session } of joinReviewSessions(reviews, sessions)) {
    const identity = reviewerIdentity(review, session);
    const key = JSON.stringify([identity.provider, identity.model, identity.effort]);
    const row = rows.get(key) ?? { ...identity, reviews: 0, verdicts: {}, linkedSessions: 0, recordedCost: null, costKnownReviews: 0, wallSeconds: null, costs: [], walls: [] };
    row.reviews++;
    row.verdicts[review.verdict] = (row.verdicts[review.verdict] ?? 0) + 1;
    if (session) {
      row.linkedSessions++;
      if (session.recordedCost !== null && session.recordedCost !== undefined) row.costs.push(session.recordedCost);
      if (session.wallSeconds !== null && session.wallSeconds !== undefined) row.walls.push(session.wallSeconds);
    }
    rows.set(key, row);
  }
  const unknownLast = (row: ReviewerReportRow): number =>
    row.provider === "unknown" && row.model === "unknown" && row.effort === "unknown" ? 1 : 0;
  return [...rows.values()]
    .map(({ costs, walls, ...row }) => ({
      ...row,
      verdicts: Object.fromEntries(Object.entries(row.verdicts).sort(([a], [b]) => a.localeCompare(b))),
      recordedCost: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
      costKnownReviews: costs.length,
      wallSeconds: walls.length ? walls.reduce((sum, wall) => sum + wall, 0) : null,
    }))
    .sort((a, b) =>
      unknownLast(a) - unknownLast(b) ||
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort),
    );
}

export function parseCorrectivePullRequestReferences(body: string, repository: string): string[] {
  const references = new Set<string>();
  for (const match of body.matchAll(/^Corrective-PR:\s*(?:#(\d+)|https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+))\s*$/gim)) {
    const prNumber = Number(match[1] ?? match[3]);
    const referencedRepository = (match[2] ?? repository).toLowerCase();
    if (Number.isInteger(prNumber) && prNumber > 0 && referencedRepository === repository.toLowerCase()) {
      references.add(`${referencedRepository}#${prNumber}`);
    }
  }
  return [...references].sort((left, right) => left.localeCompare(right));
}

export function validateAllowanceObservation(observation: AllowanceObservation): AllowanceObservation {
  for (const value of [observation.observedAt, observation.periodStart, observation.resetBoundaryAt]) {
    if (!Number.isFinite(Date.parse(value))) throw new Error("allowance timestamps must be valid ISO dates");
  }
  if (observation.periodEnd !== null && !Number.isFinite(Date.parse(observation.periodEnd))) {
    throw new Error("allowance period end must be a valid ISO date");
  }
  if (!Number.isFinite(observation.value) || observation.value < 0) throw new Error("allowance value must be non-negative");
  if (!observation.unit.trim() || !observation.batchId.trim()) throw new Error("allowance unit and batch ID are required");
  return { ...observation, contaminated: observation.contaminated, attribution: "unattributable" };
}

export function attributableAllowanceObservations(observations: AllowanceObservation[]): AllowanceObservation[] {
  return observations.filter((observation) => !observation.contaminated && observation.attribution !== "unattributable");
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
