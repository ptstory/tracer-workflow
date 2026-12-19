#!/usr/bin/env bun
/**
 * review-gate poller
 *
 * Every run: for each open PR in the target repo, find the latest `## review-gate:`
 * comment, check its head-sha against the PR's current head, and if it's a fresh
 * `needs-fix` verdict we haven't actioned, dispatch the configured harness command
 * (default `codex exec`) to do the fix pass.
 *
 * Runs under launchd on an interval (see com.tracer.review-gate-poller.plist).
 * State is a small JSON file keyed by PR number -> last-actioned SHA, so we don't
 * re-trigger on the same verdict. GitHub holds the verdicts; this file only holds
 * "what did I already act on" so the poller is idempotent.
 *
 * Requires: bun, gh (authenticated), configured harness command on PATH.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseHarnessCommand } from "../lib/harness-command";
import { evaluateFixPassCompletion, evaluateReviewGateEligibility, hasNewDurableDisposition, recordFailedAttempt, type AttemptState, type BlockingFinding, type CorrectiveReview } from "../lib/review-gate-eligibility";
import { parseGateComment, parseGateReviewMetadata, reviewerLogins, type Comment, type GateComment } from "../lib/verdict";

// --- config -------------------------------------------------------------------

const REPO = process.env.RG_REPO; // e.g. "OWNER/REPO"
const STATE_PATH =
  process.env.RG_STATE_PATH ??
  `${process.env.HOME}/.local/state/review-gate/actioned.json`;
const parsedHarnessCommand = parseHarnessCommand(process.env.RG_HARNESS_COMMAND);
if (!parsedHarnessCommand.ok) {
  console.error(parsedHarnessCommand.error);
  process.exit(1);
}
const HARNESS_COMMAND = parsedHarnessCommand.command;

const DEFAULT_STALE_IN_PROGRESS_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_STALE_IN_PROGRESS_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_STALE_IN_PROGRESS_TIMEOUT_MS = 24 * 60 * 60 * 1000;

if (!REPO) {
  console.error("RG_REPO not set (e.g. OWNER/REPO)");
  process.exit(1);
}

const repo: string = REPO;

// --- gh helpers ---------------------------------------------------------------

function gh(args: string[]): string {
  // execFileSync (not exec) so args are passed as an argv array — no shell, no
  // injection surface from PR/comment content.
  return execFileSync("gh", args, { encoding: "utf8" });
}

type PR = { number: number; headRefOid: string };
type CompareResult = { status: string; ahead_by: number; files: { filename: string }[] };

function openPRs(): PR[] {
  const out = gh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,headRefOid",
  ]);
  return JSON.parse(out);
}

type PRDetails = { labels: { name: string }[]; headRefOid: string; body?: string };
type ReviewComment = { id?: number; user: { login: string } | null; body: string; created_at: string; updated_at?: string; html_url?: string };

function prDetails(n: number, includeComments = false): PRDetails & { comments?: Comment[] } {
  const out = gh([
    "pr",
    "view",
    String(n),
    "--repo",
    repo,
    "--json",
    includeComments ? "labels,headRefOid,comments,body" : "labels,headRefOid",
  ]);
  return JSON.parse(out) as PRDetails & { comments?: Comment[] };
}

function prBodyText(n: number): string | null {
  const parsed = JSON.parse(gh(["pr", "view", String(n), "--repo", repo, "--json", "body"])) as { body?: unknown };
  return typeof parsed.body === "string" ? parsed.body : null;
}

function reviewThreadComments(pullRequestNumber: number): Comment[] {
  const out = gh(["api", `repos/${repo}/issues/${pullRequestNumber}/comments`, "--paginate", "--slurp"]);
  const pages = JSON.parse(out) as ReviewComment[][];
  return pages.flatMap((page) => page.map((comment) => ({
    author: comment.user ? { login: comment.user.login } : null,
    body: comment.body,
    createdAt: comment.created_at,
    ...(comment.id === undefined ? {} : { id: comment.id }),
    ...(comment.updated_at === undefined ? {} : { updatedAt: comment.updated_at }),
    ...(comment.html_url === undefined ? {} : { url: comment.html_url }),
  })));
}

function inlineReviewComments(pullRequestNumber: number): Comment[] {
  const out = gh(["api", `repos/${repo}/pulls/${pullRequestNumber}/comments`, "--paginate", "--slurp"]);
  const pages = JSON.parse(out) as ReviewComment[][];
  return pages.flatMap((page) => page.map((comment) => ({
    author: comment.user ? { login: comment.user.login } : null,
    body: comment.body,
    createdAt: comment.created_at,
    ...(comment.id === undefined ? {} : { id: comment.id }),
    ...(comment.updated_at === undefined ? {} : { updatedAt: comment.updated_at }),
    ...(comment.html_url === undefined ? {} : { url: comment.html_url }),
  })));
}

function compareCommits(baseSha: string, headSha: string): CompareResult {
  if (baseSha === headSha) return { status: "identical", ahead_by: 0, files: [] };
  const out = gh(["api", `repos/${repo}/compare/${baseSha}...${headSha}`, "--paginate", "--slurp"]);
  const parsed = JSON.parse(out) as Partial<CompareResult> | Partial<CompareResult>[];
  const pages = Array.isArray(parsed) ? parsed : [parsed];
  const firstPage = pages[0];
  const files = pages.flatMap((page) => page.files ?? []);
  if (!firstPage || typeof firstPage.status !== "string" || typeof firstPage.ahead_by !== "number" || files.length >= 300 ||
    files.some((file) => typeof file.filename !== "string")) {
    throw new Error(`Unable to establish complete changed-file comparison from ${baseSha} to ${headSha}`);
  }
  return { status: firstPage.status, ahead_by: firstPage.ahead_by, files };
}

function correctiveReviewHistory(comments: Comment[], pullRequestNumber: number, trustedLogins: readonly string[]): CorrectiveReview[] {
  const reviews = comments
    .filter((comment) => comment.body.startsWith("## review-gate:") && comment.author?.login &&
      trustedLogins.some((login) => login.trim().toLowerCase() === comment.author?.login.toLowerCase()))
    .map((comment) => {
      const parsed = parseGateComment([comment], { pullRequestNumber, trustedReviewerLogins: trustedLogins });
      const metadata = parseGateReviewMetadata(comment.body);
      return parsed.kind === "parsed" && metadata
        ? { commentedAt: parsed.verdict.commentedAt, headSha: parsed.verdict.headSha, blockingTargets: metadata.blockingTargets, rebaseline: metadata.rebaseline }
        : null;
    })
    .filter((review): review is NonNullable<typeof review> => review !== null)
    .sort((left, right) => left.commentedAt.localeCompare(right.commentedAt));

  const history: CorrectiveReview[] = [];
  let previousSha: string | null = null;
  let previousTargetsKnown = true;
  for (const review of reviews) {
    if (previousSha !== null && !review.rebaseline && !previousTargetsKnown) {
      throw new Error(`Cannot derive corrective-round history for PR #${pullRequestNumber}: prior verdict has no blocking set`);
    }
    if (review.blockingTargets === null && previousSha !== null) {
      throw new Error(`Cannot derive corrective-round history for PR #${pullRequestNumber}: prior verdict has no blocking set`);
    }
    const comparison = previousSha === null || review.rebaseline || previousSha === review.headSha
      ? null
      : compareCommits(previousSha, review.headSha);
    if (comparison && (comparison.status !== "ahead" || comparison.ahead_by < 1)) {
      throw new Error(`Cannot derive corrective-round history for PR #${pullRequestNumber}: non-linear history between ${previousSha} and ${review.headSha}`);
    }
    const changedFilesSincePrevious = comparison?.files.map((file) => file.filename) ?? [];
    history.push({
      blockingTargets: review.blockingTargets ?? [],
      changedFilesSincePrevious,
      rebaseline: review.rebaseline || previousSha === null,
    });
    previousSha = review.headSha;
    previousTargetsKnown = review.blockingTargets !== null;
  }
  return history;
}

// Returns the trusted verdict comment the fix pass is dispatched for, with its blocking
// findings. The source comment is passed through to completion so a same-head PR-body
// correction can only be credited against this exact verdict.
function blockingFindingsForVerdict(comments: Comment[], verdict: GateComment, pullRequestNumber: number, trustedLogins: readonly string[]): { blockingFindings: BlockingFinding[]; source: Comment } | null {
  const matches = comments.flatMap((comment) => {
    if (!comment.author?.login || !trustedLogins.some((login) => login.trim().toLowerCase() === comment.author?.login.toLowerCase())) return [];
    const parsed = parseGateComment([comment], { pullRequestNumber, trustedReviewerLogins: trustedLogins });
    const metadata = parseGateReviewMetadata(comment.body);
    if (parsed.kind !== "parsed" || !metadata || parsed.verdict.headSha !== verdict.headSha || parsed.verdict.verdict !== "needs-fix") return [];
    return [{ commentedAt: parsed.verdict.commentedAt, blockingFindings: metadata.blockingFindings, blockingFindingsComplete: metadata.blockingFindingsComplete, source: comment }];
  }).sort((left, right) => left.commentedAt.localeCompare(right.commentedAt));
  const latest = matches.at(-1);
  if (!latest || !latest.blockingFindingsComplete || latest.commentedAt !== verdict.commentedAt) return null;
  return { blockingFindings: latest.blockingFindings, source: latest.source };
}

function authenticatedLogin(): string {
  return gh(["api", "user", "--jq", ".login"]).trim();
}

// --- state --------------------------------------------------------------------

type StateRecord = AttemptState & {
  createdAt: number;
  updatedAt: number;
  exitCode: number | null;
  error: string | null;
  resultingSha: string | null;
};

type State = Record<string, StateRecord>;

function parseAttempt(record: StateRecord | null): AttemptState | null {
  if (!record) return null;
  return {
    headSha: record.headSha,
    status: record.status,
    attempts: record.attempts,
    lastAttemptAt: record.lastAttemptAt,
    nextRetryAt: record.nextRetryAt,
    ...(record.verdictKey === undefined ? {} : { verdictKey: record.verdictKey }),
  };
}

function nowMs(): number {
  const raw = process.env.RG_NOW_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/(Authorization\s*[:=]\s*Bearer\s+)[^\s"'`,;]+/gi, "$1[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|credential|credentials|authorization)["']?)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}"']+)/gi, "$1[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
}

function sanitizeText(value: string): string {
  const firstLine = value.split(/\r?\n/).find((line) => line.trim().length > 0) ?? value;
  return redactSensitiveText(firstLine.trim()).slice(0, 500);
}

function sanitizeError(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return sanitizeText(stderr);
    if (Buffer.isBuffer(stderr)) return sanitizeText(stderr.toString("utf8"));

    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return sanitizeText(message);
  }

  if (typeof error === "string" && error.trim()) return sanitizeText(error);

  return "unknown error";
}

type HarnessFailureKind = "unavailable" | "auth" | "usage" | "failed";

class HarnessPassError extends Error {
  readonly kind: HarnessFailureKind;
  readonly exitCode: number | null;

  constructor(kind: HarnessFailureKind, message: string, exitCode: number | null) {
    super(message);
    this.name = "HarnessPassError";
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

function rawErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    const parts: string[] = [];
    for (const key of ["stderr", "stdout"] as const) {
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === "string") parts.push(value);
      else if (Buffer.isBuffer(value)) parts.push(value.toString("utf8"));
    }
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") parts.push(message);
    return parts.join("\n");
  }
  return typeof error === "string" ? error : "";
}

type HarnessFailureClassification = {
  kind: HarnessFailureKind;
  code: string | null;
};

const STRUCTURED_AUTH_CODES = new Set([
  "authentication_error",
  "auth_error",
  "unauthorized",
  "invalid_api_key",
  "invalid_credentials",
  "login_required",
  "not_logged_in",
  "token_expired",
  "permission_denied",
]);
const STRUCTURED_USAGE_CODES = new Set([
  "usage_limit_reached",
  "usage_limit_exceeded",
  "usage_exhausted",
  "quota_exceeded",
  "insufficient_quota",
  "plan_limit_reached",
  "plan_exhausted",
  "billing_hard_limit_reached",
  "rate_limit_exceeded",
  "too_many_requests",
]);
const STRUCTURED_UNAVAILABLE_CODES = new Set([
  "command_not_found",
  "command_unavailable",
  "harness_unavailable",
  "executable_not_found",
  "not_executable",
]);

function collectStructuredErrorCodes(text: string): string[] {
  const codes = new Set<string>();
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 8 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase();
      if (typeof nested === "string" && ["type", "code", "error", "error_type", "reason", "name"].includes(normalizedKey)) {
        const token = nested.trim().toLowerCase();
        if (token) codes.add(token);
      } else if (nested && typeof nested === "object") {
        visit(nested, depth + 1);
      }
    }
  };

  const candidates = new Set<string>();
  const trimmed = text.trim();
  if (trimmed) candidates.add(trimmed);
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate.startsWith("{") || candidate.startsWith("[")) candidates.add(candidate);
  }
  for (const candidate of candidates) {
    try {
      visit(JSON.parse(candidate));
    } catch {
      continue;
    }
  }
  return [...codes];
}

function classifyHarnessFailure(error: unknown): HarnessFailureClassification {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
    return { kind: "unavailable", code: String(code) };
  }

  const status = exitCodeFrom(error);
  if (status === 126 || status === 127) return { kind: "unavailable", code: String(status) };
  if (status === 401 || status === 403) return { kind: "auth", code: String(status) };
  if (status === 429) return { kind: "usage", code: String(status) };

  const text = rawErrorText(error);
  const structuredCodes = collectStructuredErrorCodes(text);
  const structuredUsage = structuredCodes.find((token) => STRUCTURED_USAGE_CODES.has(token));
  if (structuredUsage) return { kind: "usage", code: structuredUsage };
  const structuredAuth = structuredCodes.find((token) => STRUCTURED_AUTH_CODES.has(token));
  if (structuredAuth) return { kind: "auth", code: structuredAuth };
  const structuredUnavailable = structuredCodes.find((token) => STRUCTURED_UNAVAILABLE_CODES.has(token));
  if (structuredUnavailable) return { kind: "unavailable", code: structuredUnavailable };

  if (/not logged in|please (?:run )?[^\n]*login|login required|authentication (?:failed|required|error)|unauthorized|invalid[ _-]?api[ _-]?key|api key (?:missing|invalid|expired)|token[ _-]?(?:expired|invalid)|credentials? (?:missing|invalid|expired)|\b401\b/i.test(text)) {
    return { kind: "auth", code: null };
  }
  if (/usage[ _-]?(?:limit|exhausted)|plan[ _-]?(?:limit|exhausted)|quota[ _-]?(?:exceeded|exhausted|limit)|limit[ _-]?reached|out of credits|credits? exhausted|weekly limit|5-hour limit|too many requests|\b429\b|rate[ _-]?limit/i.test(text)) {
    return { kind: "usage", code: null };
  }
  return { kind: "failed", code: null };
}

function safeHarnessFailureMessage(classification: HarnessFailureClassification, exitCode: number | null): string {
  const base =
    classification.kind === "unavailable"
      ? "configured harness executable is unavailable"
      : classification.kind === "auth"
        ? "configured harness reported an authentication failure"
        : "configured harness reported plan or usage exhaustion";
  const details = [
    classification.code ? `code=${classification.code}` : null,
    exitCode !== null ? `exit=${exitCode}` : null,
  ].filter(Boolean);
  return details.length > 0 ? `${base} (${details.join(", ")})` : base;
}

function exitCodeFrom(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") return status;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number") return code;
  return null;
}

function staleInProgressTimeoutMs(): number {
  const raw = process.env.RG_STALE_IN_PROGRESS_TIMEOUT_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (
      Number.isFinite(parsed) &&
      parsed >= MIN_STALE_IN_PROGRESS_TIMEOUT_MS &&
      parsed <= MAX_STALE_IN_PROGRESS_TIMEOUT_MS
    ) {
      return parsed;
    }
  }
  return DEFAULT_STALE_IN_PROGRESS_TIMEOUT_MS;
}

function normalizeRecord(raw: unknown): StateRecord | null {
  if (!raw) return null;

  if (typeof raw === "string") {
    return {
      headSha: raw,
      status: "completed",
      attempts: 1,
      createdAt: 0,
      lastAttemptAt: 0,
      updatedAt: 0,
      nextRetryAt: null,
      exitCode: null,
      error: null,
      resultingSha: null,
    };
  }

  if (typeof raw !== "object") return null;

  const record = raw as Partial<StateRecord> & { status?: unknown };
  if (typeof record.headSha !== "string" || !record.headSha) return null;

  const status =
    record.status === "completed" || record.status === "failed" || record.status === "escalated"
      ? record.status
      : "in-progress";

  return {
    headSha: record.headSha,
    status,
    attempts: typeof record.attempts === "number" && record.attempts > 0 ? record.attempts : 1,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    lastAttemptAt: typeof record.lastAttemptAt === "number" ? record.lastAttemptAt : 0,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    nextRetryAt: typeof record.nextRetryAt === "number" ? record.nextRetryAt : null,
    exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
    error: typeof record.error === "string" ? record.error : null,
    resultingSha: typeof record.resultingSha === "string" ? record.resultingSha : null,
    ...(typeof record.verdictKey === "string" && record.verdictKey ? { verdictKey: record.verdictKey } : {}),
  };
}

function loadState(): State {
  if (!existsSync(STATE_PATH)) return {};
  const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Record<string, unknown>;
  const state: State = {};
  let migrated = false;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") migrated = true;
    const record = normalizeRecord(value);
    if (record) state[key] = record;
  }
  if (migrated) saveState(state);
  return state;
}

function saveState(s: State): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

// --- action -------------------------------------------------------------------

// Single configured command surface for automated fix dispatch (reviews run through codex-gate).
function dispatchHarnessPass(prompt: string): void {
  try {
    const out = execFileSync(HARNESS_COMMAND.executable, [...HARNESS_COMMAND.args, prompt], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      cwd: process.env.RG_WORKDIR ?? process.cwd(),
    });
    console.log(out);
  } catch (error) {
    const classification = classifyHarnessFailure(error);
    const exitCode = exitCodeFrom(error);
    const message = classification.kind === "failed"
      ? sanitizeError(error)
      : safeHarnessFailureMessage(classification, exitCode);
    throw new HarnessPassError(classification.kind, message, exitCode);
  }
}

function triggerFixPass(pr: PR): void {
  const prompt =
    `A review-gate verdict on PR #${pr.number} in ${REPO} is needs-fix ` +
    `for head ${pr.headRefOid}. Read the latest \`## review-gate:\` comment, ` +
    `verify its head-sha matches ${pr.headRefOid}, then run the fix pass: apply ` +
    `from-pr-review to the fix-now findings, push, and reply per thread. ` +
    `Do not merge. Follow the review-gate verdict-contract.`;

  // The poller persists its own state; capture the worker's output for logging.
  dispatchHarnessPass(prompt);
}

// --- main ---------------------------------------------------------------------

function main(): number {
  reviewerLogins();
  const state = loadState();
  const now = nowMs();

  for (const pr of openPRs()) {
    const details = prDetails(pr.number);
    const comments = reviewThreadComments(pr.number);
    const inlineComments = inlineReviewComments(pr.number);
    const existing = state[String(pr.number)];
    const previousComments = [...comments, ...inlineComments];
    let reviewHistory: CorrectiveReview[];
    try {
      reviewHistory = correctiveReviewHistory(comments, pr.number, (process.env.TRACER_REVIEWER_LOGINS ?? "").split(","));
    } catch (error) {
      console.warn(`PR #${pr.number}: unable to establish corrective-round history: ${sanitizeError(error)}`);
      continue;
    }
    const decision = evaluateReviewGateEligibility({
      pullRequestNumber: pr.number,
      currentHeadSha: pr.headRefOid,
      currentLabels: details.labels.map((label) => label.name),
      comments,
      trustedReviewerLogins: (process.env.TRACER_REVIEWER_LOGINS ?? "").split(","),
      correctiveReviewHistory: reviewHistory,
      priorAttempt: parseAttempt(existing),
      now,
      staleInProgressTimeoutMs: staleInProgressTimeoutMs(),
    });
    if (decision.kind === "notify-only") {
      console.log(`PR #${pr.number}: needs-human; notify human with next action: ${decision.nextAction}`);
      continue;
    }
    if (decision.kind === "stop") {
      if (decision.reason === "malformed-verdict") {
        console.warn(`PR #${pr.number}: review-gate comment is unparseable; skipping`);
      }
      if (decision.reason === "attempt-limit" && existing && existing.status !== "escalated") {
        state[String(pr.number)] = { ...existing, status: "escalated", updatedAt: now };
        saveState(state);
      }
      continue;
    }

    const record: StateRecord = {
      ...decision.attempt,
      createdAt: decision.attempt.attempts === 1 ? now : existing?.createdAt ?? now,
      updatedAt: now,
      exitCode: null,
      error: null,
      resultingSha: null,
    };
    const key = String(pr.number);
    state[key] = record;
    saveState(state);

    console.log(`PR #${pr.number}: needs-fix on ${pr.headRefOid}, triggering fix pass`);
    try {
      const actingLogin = authenticatedLogin();
      // Captured at the dispatch boundary so a PR-body correction record is checked against
      // the body the worker actually started from, not against its own before snapshot.
      const bodyBeforePass = prBodyText(pr.number);
      triggerFixPass(pr);
      const finishedAt = nowMs();
      const updatedDetails = prDetails(pr.number, true);
      const updatedComments = [
        ...(updatedDetails.comments ?? []),
        ...reviewThreadComments(pr.number),
        ...inlineReviewComments(pr.number),
      ];
      const resultingSha = updatedDetails.headRefOid;
      const progressComparison = resultingSha === decision.verdict.headSha
        ? null
        : compareCommits(decision.verdict.headSha, resultingSha);
      const verifiedPrProgress = progressComparison?.status === "ahead" && progressComparison.ahead_by > 0;
      const trustedReviewerLogins = (process.env.TRACER_REVIEWER_LOGINS ?? "").split(",");
      const dispatched = blockingFindingsForVerdict(comments, decision.verdict, pr.number, trustedReviewerLogins);
      const durableDispositionRecorded = dispatched !== null && hasNewDurableDisposition(previousComments, updatedComments, {
        repository: repo,
        pullRequestNumber: pr.number,
        authorLogin: actingLogin,
        headSha: decision.verdict.headSha,
        resultingHeadSha: resultingSha,
        changedFilesSinceHead: progressComparison?.files.map((file) => file.filename) ?? [],
        blockingFindings: dispatched.blockingFindings,
        selectedVerdict: dispatched.source,
        trustedReviewerLogins,
        prBody: typeof updatedDetails.body === "string" ? updatedDetails.body : null,
        prBodyBefore: bodyBeforePass,
      });
      const completion = evaluateFixPassCompletion({ exitCode: 0, verifiedPrProgress, durableDispositionRecorded });
      if (completion.kind === "failed") {
        state[key] = {
          ...state[key],
          ...recordFailedAttempt(state[key], finishedAt),
          updatedAt: finishedAt,
          exitCode: 0,
          error: completion.reason,
        };
      } else {
        state[key] = {
          ...state[key],
          status: "completed",
          updatedAt: finishedAt,
          resultingSha,
        };
      }
      saveState(state);
    } catch (error) {
      const failedAt = nowMs();
      if (error instanceof HarnessPassError && error.kind !== "failed") {
        state[key] = {
          ...state[key],
          ...recordFailedAttempt(state[key], failedAt, true),
          updatedAt: failedAt,
          exitCode: error.exitCode,
          error: `harness-${error.kind}: ${error.message}`,
        };
        saveState(state);
        console.error(`PR #${pr.number}: configured harness ${error.kind} failure: ${error.message}`);
        return 1;
      }
      state[key] = {
        ...state[key],
        ...recordFailedAttempt(state[key], failedAt),
        updatedAt: failedAt,
        exitCode: error instanceof HarnessPassError ? error.exitCode : exitCodeFrom(error),
        error: error instanceof HarnessPassError ? error.message : sanitizeError(error),
      };
      saveState(state);
    }
  }
  return 0;
}

process.exitCode = main();
