#!/usr/bin/env bun

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  attributableAllowanceObservations,
  allowlistedSessionFields,
  buildTaskLifecycle,
  isSessionRole,
  isSubagentSession,
  joinReviewSessions,
  median,
  normalizeGitHubRemote,
  normalizeReviewEvent,
  parseCorrectivePullRequestReferences,
  reviewEvents,
  summarizeAttemptSessions,
  summarizeReviewsByReviewer,
  unsuccessfulSessionSummary,
  validateAllowanceObservation,
  type AllowanceObservation,
  type AttemptRecord,
  type CrushSession,
  type Harness,
  type ReviewEvent,
  type SessionMarker,
  type SessionRole,
} from "./lib";
import { summarizeCodexLog } from "./codex";
import {
  defaultOpenCodeStorePath,
  readOpenCodeStore,
  summarizeOpenCodeSession,
  type OpenCodeSessionMetadata,
} from "./opencode";

const ROOT =
  process.env.TRACER_MODEL_TELEMETRY_ROOT ??
  join(homedir(), ".local/state/tracer/model-telemetry");
const MARKERS_DIR = join(ROOT, "sessions");
// Role markers for OpenCode sessions and Codex reviewer markers live in
// subdirectories, which the top-level Crush marker scan does not read.
const OPENCODE_ROLE_DIR = join(MARKERS_DIR, "opencode");
const CODEX_MARKERS_DIR = join(MARKERS_DIR, "codex");
const ATTEMPTS_PATH = join(ROOT, "attempts.jsonl");
const REVIEW_SESSIONS_PATH = join(ROOT, "review-sessions.jsonl");
const REVIEWS_PATH = join(ROOT, "reviews.jsonl");
const ALLOWANCE_PATH = join(ROOT, "allowance-observations.jsonl");

function arg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const MAX_SUBPROCESS_OUTPUT_BYTES = 16 * 1024 * 1024;

type ExecFailureReason = "output limit exceeded" | "executable missing" | "nonzero exit code";
type CommandResult = { ok: true; output: string } | { ok: false; reason: ExecFailureReason };

function execFailureReason(error: unknown): ExecFailureReason {
  const failure = error as { code?: unknown; errno?: unknown; status?: unknown; signal?: unknown };
  if (failure?.code === "ENOBUFS" || failure?.errno === "ENOBUFS") return "output limit exceeded";
  if (typeof failure?.status === "number" || typeof failure?.signal === "string") return "nonzero exit code";
  return "executable missing";
}

function runExec(command: string, args: string[], cwd: string): CommandResult {
  try {
    return {
      ok: true,
      output: execFileSync(command, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: MAX_SUBPROCESS_OUTPUT_BYTES,
      }).trim(),
    };
  } catch (error) {
    return { ok: false, reason: execFailureReason(error) };
  }
}

function safeExec(command: string, args: string[], cwd: string): string | null {
  const result = runExec(command, args, cwd);
  return result.ok ? result.output : null;
}

type CrushReadResult =
  | { ok: true; session: CrushSession }
  | { ok: false; reason: ExecFailureReason | "invalid JSON" };

function readCrushSession(command: string, sessionId: string, cwd: string): CrushReadResult {
  const result = runExec(command, ["session", "show", sessionId, "--json"], cwd);
  if (!result.ok) return result;
  try {
    const parsed = JSON.parse(result.output) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "invalid JSON" };
    }
    return { ok: true, session: parsed as CrushSession };
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
}

function crushExecutable(): string {
  const patched = join(homedir(), ".local/share/crush-patched/current/crush");
  try {
    if (statSync(patched).isFile()) {
      accessSync(patched, constants.X_OK);
      return patched;
    }
  } catch {}
  return "crush";
}

function gitContext(cwd: string): Pick<SessionMarker, "repo" | "branch" | "headSha"> {
  const root = safeExec("git", ["rev-parse", "--show-toplevel"], cwd);
  if (!root) return { repo: null, branch: null, headSha: null };
  const remote = safeExec("git", ["remote", "get-url", "origin"], root);
  return {
    repo: normalizeGitHubRemote(remote),
    branch: safeExec("git", ["branch", "--show-current"], root),
    headSha: safeExec("git", ["rev-parse", "HEAD"], root),
  };
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

function writeJsonl<T>(path: string, rows: T[]): void {
  atomicWrite(path, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

const SESSION_ID = /^[A-Za-z0-9_-]+$/;

type OpenCodeRoleMarker = {
  version: 1;
  harness: "opencode";
  sessionId: string;
  role: SessionRole;
  markedAt: string;
  // The checkout the mark was run from, observed when marking. A reviewer
  // session's reviewed commit comes from here, not from the checkout at its
  // first sync, which may have moved on. Markers written before these fields
  // existed have none of them.
  cwd?: string;
  gitRoot?: string | null;
  repo?: string | null;
  branch?: string | null;
  headSha?: string | null;
};

type CodexMarker = {
  version: 1;
  harness: "codex";
  markerId: string;
  role: "reviewer";
  logPath: string;
  threadId: string;
  cwd: string;
  firstSeenAt: string;
  startedAt: string | null;
  configuredModel: string | null;
  configuredProvider: string | null;
  configuredEffort: string | null;
  repo: string | null;
  branch: string | null;
  headSha: string | null;
};

// mark runs from harness hooks, so a bad argument prints a warning and writes
// nothing rather than failing the hook.
function warn(message: string): void {
  process.stderr.write(`warning: ${message}\n`);
}

function markRole(args: string[]): SessionRole | undefined | "invalid" {
  const value = arg(args, "--role") ?? process.env.TRACER_SESSION_ROLE;
  if (value === undefined || value === "") return undefined;
  if (!isSessionRole(value)) {
    warn(`unknown session role "${value}"; expected implementer or reviewer; no marker written`);
    return "invalid";
  }
  return value;
}

function mark(args: string[]): void {
  const harness = arg(args, "--harness") ?? "crush";
  const role = markRole(args);
  if (role === "invalid") return;
  if (harness === "opencode") return markOpenCode(args, role);
  if (harness === "codex") return markCodex(args, role);
  if (harness !== "crush") {
    warn(`unknown harness "${harness}"; expected crush, opencode or codex; no marker written`);
    return;
  }

  const sessionId = arg(args, "--session") ?? process.env.CRUSH_SESSION_ID;
  if (!sessionId || !SESSION_ID.test(sessionId)) return;

  const markerPath = join(MARKERS_DIR, `${sessionId}.json`);
  if (existsSync(markerPath)) return;

  const cwd = resolve(arg(args, "--cwd") ?? process.env.CRUSH_CWD ?? process.cwd());
  const projectDir = arg(args, "--project-dir") ?? process.env.CRUSH_PROJECT_DIR ?? null;
  mkdirSync(MARKERS_DIR, { recursive: true });
  const git = gitContext(cwd);
  const marker: SessionMarker = {
    version: 1,
    sessionId,
    cwd,
    projectDir,
    configuredModel: process.env.CRUSH_MODEL ?? null,
    firstSeenAt: new Date().toISOString(),
    ...git,
    ...(role ? { role } : {}),
  };
  atomicWrite(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
}

function markOpenCode(args: string[], role: SessionRole | undefined): void {
  const sessionId = arg(args, "--session");
  if (!sessionId || !SESSION_ID.test(sessionId)) {
    warn("mark --harness opencode needs --session with an OpenCode session ID; no marker written");
    return;
  }
  if (!role) {
    warn("mark --harness opencode needs --role; no marker written");
    return;
  }
  const markerPath = join(OPENCODE_ROLE_DIR, `${sessionId}.json`);
  if (existsSync(markerPath)) return;
  const cwd = resolve(arg(args, "--cwd") ?? process.cwd());
  const marker: OpenCodeRoleMarker = {
    version: 1,
    harness: "opencode",
    sessionId,
    role,
    markedAt: new Date().toISOString(),
    cwd,
    gitRoot: safeExec("git", ["rev-parse", "--show-toplevel"], cwd),
    ...gitContext(cwd),
  };
  atomicWrite(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
}

function markCodex(args: string[], role: SessionRole | undefined): void {
  if (role !== "reviewer") {
    warn("mark --harness codex records reviewer sessions only and needs --role reviewer; no marker written");
    return;
  }
  const log = arg(args, "--codex-log");
  if (!log) {
    warn("mark --harness codex needs --codex-log with the path of the saved codex exec --json output; no marker written");
    return;
  }
  const startedAt = arg(args, "--started-at") ?? null;
  if (startedAt !== null && !Number.isFinite(Date.parse(startedAt))) {
    warn(`--started-at "${startedAt}" is not an ISO time; no marker written`);
    return;
  }
  const logPath = resolve(log);
  let threadId: string | null = null;
  try {
    threadId = summarizeCodexLog(readFileSync(logPath, "utf8")).threadId;
  } catch {
    threadId = null;
  }
  if (threadId === null) {
    warn(`no Codex thread.started event with a thread ID in ${logPath}; mark after codex exec has written its log; no marker written`);
    return;
  }
  // One marker per review: the same log path reused for a later review holds a
  // new thread ID and gets its own marker.
  const markerId = createHash("sha256").update(`${logPath}\0${threadId}`).digest("hex").slice(0, 32);
  const markerPath = join(CODEX_MARKERS_DIR, `${markerId}.json`);
  if (existsSync(markerPath)) return;
  const cwd = resolve(arg(args, "--cwd") ?? process.cwd());
  const marker: CodexMarker = {
    version: 1,
    harness: "codex",
    markerId,
    role,
    logPath,
    threadId,
    cwd,
    firstSeenAt: new Date().toISOString(),
    startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
    configuredModel: arg(args, "--model") ?? null,
    configuredProvider: arg(args, "--provider") ?? null,
    configuredEffort: arg(args, "--effort") ?? null,
    ...gitContext(cwd),
  };
  atomicWrite(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
}

function readMarkerDirectory<T>(directory: string): T[] {
  if (!existsSync(directory)) return [];
  const markers: T[] = [];
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".json")).sort()) {
    try {
      markers.push(JSON.parse(readFileSync(join(directory, name), "utf8")) as T);
    } catch {
      warn(`could not read marker ${join(directory, name)}`);
    }
  }
  return markers;
}

type PRInfo = {
  number: number;
  state: string;
  mergedAt: string | null;
  headRefOid: string;
  headRefName: string;
  closingIssuesReferences?: Array<{ number?: number }>;
  body?: string;
  comments?: Array<{
    author?: { login?: string | null } | null;
    body?: string;
    createdAt?: string;
  }>;
};

function markerExecCwd(marker: SessionMarker): string {
  if (existsSync(marker.cwd)) return marker.cwd;
  if (marker.projectDir && existsSync(marker.projectDir)) return marker.projectDir;
  return homedir();
}

function prView(repo: string, number: number, cwd: string): PRInfo | null {
  const out = safeExec(
    "gh",
    [
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,state,mergedAt,headRefOid,headRefName,body,closingIssuesReferences,comments",
    ],
    cwd,
  );
  return out ? (JSON.parse(out) as PRInfo) : null;
}

type FindPrOptions = {
  // Reviewer sessions review one commit. They link to the one PR that contains
  // it, even after that PR's head has moved on, and never by branch name alone.
  reviewer?: boolean;
  // Whether the marker's checkout still belongs to its repository, so its
  // origin/HEAD may decide the default branch.
  useLocalEvidence?: boolean;
};

function prList(repo: string, branch: string, cwd: string, requireComplete = false): PRInfo[] | null {
  const limit = requireComplete ? 100 : 20;
  const out = safeExec(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "all",
      "--head",
      branch,
      "--limit",
      String(limit),
      "--json",
      "number,state,mergedAt,headRefOid,headRefName,body,closingIssuesReferences,comments",
    ],
    cwd,
  );
  if (!out) return null;
  try {
    const parsed = JSON.parse(out) as unknown;
    if (!Array.isArray(parsed)) return null;
    // gh pr list stops at its requested limit. A saturated result cannot
    // establish uniqueness, even if it contains only one exact-head PR.
    if (requireComplete && (parsed.length >= limit || !parsed.every((pr) =>
      hasPrIdentity(pr) && typeof pr.headRefOid === "string" && /^[0-9a-f]{40}$/i.test(pr.headRefOid)))) return null;
    return parsed as PRInfo[];
  } catch {
    return null;
  }
}

function hasPrIdentity(pr: unknown): pr is { number: number } & Record<string, unknown> {
  return typeof pr === "object" && pr !== null &&
    "number" in pr && typeof pr.number === "number" && Number.isInteger(pr.number) && pr.number > 0;
}

// A reviewer session reviews one commit and links to the one PR that holds it.
// Every PR found at that exact commit, by the session's branch name and by the
// commit lookup together, is counted before anything is linked: exactly one
// such PR is linked, and more than one leaves the session unlinked. With none
// at that commit, a single PR that contains it (its head has moved on) is
// linked; several are ambiguous. The branch name alone never links.
function findReviewerPr(marker: SessionMarker, cwd: string): PRInfo | null {
  if (!marker.repo || !marker.headSha) return null;
  const sha = marker.headSha.toLowerCase();
  const branchPulls = marker.branch ? prList(marker.repo, marker.branch, cwd, true) : [];
  const containing = pullsContainingCommit(marker.repo, marker.headSha, cwd, true);
  if (branchPulls === null || containing === null) return null;
  const branchExact = branchPulls.filter((pr) => pr.headRefOid.toLowerCase() === sha);
  const atHead = new Set<number>([
    ...branchExact.map((pr) => pr.number),
    ...containing.filter((entry) => entry.headSha.toLowerCase() === sha).map((entry) => entry.number),
  ]);
  let chosen: number | null = null;
  if (atHead.size === 1) chosen = [...atHead][0];
  else if (atHead.size === 0 && containing.length === 1) chosen = containing[0].number;
  if (chosen === null) return null;
  return branchExact.find((pr) => pr.number === chosen) ?? prView(marker.repo, chosen, cwd);
}

function findPr(marker: SessionMarker, options: FindPrOptions = {}): PRInfo | null {
  if (!marker.repo) return null;
  const cwd = markerExecCwd(marker);
  if (options.reviewer === true) return findReviewerPr(marker, cwd);
  // A detached HEAD has no branch name and keeps the fallback to the PR that
  // contains its commit, as before.
  // A session on the default branch shares its branch name with unrelated PRs
  // (for example a PR opened from another fork's main), so it links only to a
  // PR whose head is the session's own head SHA. When the default branch cannot
  // be determined, the caller's eligibility check has already decided.
  let exactOnly: boolean | null = null;
  const requiresExactHead = (): boolean => {
    if (exactOnly === null) {
      const defaultBranch = (options.useLocalEvidence ? defaultBranchFromGit(cwd) : null) ??
        defaultBranchFromGitHub(marker.repo, cwd);
      exactOnly = Boolean(marker.branch) && defaultBranch === marker.branch;
    }
    return exactOnly;
  };

  if (marker.branch) {
    const prs = prList(marker.repo, marker.branch, cwd) ?? [];
    const exact = marker.headSha ? prs.find((pr) => pr.headRefOid === marker.headSha) : null;
    if (exact) return exact;
    const newest = [...prs].sort((a, b) => b.number - a.number)[0];
    if (newest && !requiresExactHead()) return newest;
  }

  if (!marker.headSha) return null;
  const containing = pullsContainingCommit(marker.repo, marker.headSha, cwd);
  const first = containing?.[0];
  if (!first) return null;
  const pr = prView(marker.repo, first.number, cwd);
  if (pr && pr.headRefOid !== marker.headSha && requiresExactHead()) return null;
  return pr;
}

// The pull requests in a repository that contain a commit, with each one's
// current head. Reviewer selection needs every page and every PR identity;
// null means the lookup did not establish a complete result.
function pullsContainingCommit(repo: string, sha: string, cwd: string, requireComplete = false): Array<{ number: number; headSha: string }> | null {
  const raw = safeExec(
    "gh",
    [
      "api",
      `repos/${repo}/commits/${sha}/pulls?per_page=100`,
      ...(requireComplete ? ["--paginate", "--slurp"] : ["--jq", "[.[] | {number, headSha: .head.sha}]"]),
    ],
    cwd,
  );
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    if (requireComplete) {
      if (parsed.length === 0 || !parsed.every(Array.isArray)) return null;
      const pulls: Array<{ number: number; headSha: string }> = [];
      for (const pr of parsed.flat()) {
        if (!hasPrIdentity(pr) || typeof pr.head !== "object" || pr.head === null ||
          !("sha" in pr.head) || typeof pr.head.sha !== "string" || !/^[0-9a-f]{40}$/i.test(pr.head.sha)) return null;
        pulls.push({ number: pr.number, headSha: pr.head.sha });
      }
      return pulls;
    }
    return parsed.filter(
      (entry): entry is { number: number; headSha: string } =>
        typeof entry === "object" && entry !== null &&
        Number.isInteger((entry as { number?: unknown }).number) && (entry as { number: number }).number > 0 &&
        typeof (entry as { headSha?: unknown }).headSha === "string",
    );
  } catch {
    return null;
  }
}

function writeAllowanceObservation(args: string[]): void {
  const value = Number(arg(args, "--value"));
  if (!Number.isFinite(value)) throw new Error("--value must be a number");
  const observation = validateAllowanceObservation({
    version: 1,
    observedAt: arg(args, "--observed-at") ?? new Date().toISOString(),
    value,
    unit: arg(args, "--unit") ?? "",
    periodStart: arg(args, "--period-start") ?? "",
    periodEnd: arg(args, "--period-end") ?? null,
    resetBoundaryAt: arg(args, "--reset-boundary") ?? "",
    batchId: arg(args, "--batch") ?? "",
    contaminated: args.includes("--contaminated"),
    attribution: "unattributable",
  });
  mkdirSync(ROOT, { recursive: true });
  const observations = readJsonl<AllowanceObservation>(ALLOWANCE_PATH);
  observations.push(observation);
  writeJsonl(ALLOWANCE_PATH, observations);
  process.stdout.write(`Recorded one unattributable account-level allowance observation in batch ${observation.batchId}.\n`);
}

function normalizeAttempt(record: AttemptRecord): AttemptRecord {
  const legacy = record as Partial<AttemptRecord> & AttemptRecord;
  return {
    ...legacy,
    harness: legacy.harness ?? "crush",
    harnessVersion: legacy.harnessVersion ?? null,
    parentSessionId: legacy.parentSessionId ?? null,
    activeSeconds: legacy.activeSeconds ?? null,
    toolErrors: legacy.toolErrors ?? 0,
    compactionCount: legacy.compactionCount ?? 0,
    operatorMessages: legacy.operatorMessages ?? null,
    cumulativeInputTokens: legacy.cumulativeInputTokens ?? null,
    cumulativeOutputTokens: legacy.cumulativeOutputTokens ?? null,
    cumulativeReasoningTokens: legacy.cumulativeReasoningTokens ?? null,
    cumulativeCacheReadTokens: legacy.cumulativeCacheReadTokens ?? null,
    cumulativeCacheWriteTokens: legacy.cumulativeCacheWriteTokens ?? null,
  };
}

function linkedWorktree(cwd: string): boolean {
  const gitDir = safeExec("git", ["rev-parse", "--git-dir"], cwd);
  const commonDir = safeExec("git", ["rev-parse", "--git-common-dir"], cwd);
  if (!gitDir || !commonDir) return false;
  return resolve(cwd, gitDir) !== resolve(cwd, commonDir);
}

function defaultBranchFromGit(cwd: string): string | null {
  const originHead = safeExec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd);
  return originHead ? originHead.replace(/^origin\//, "") : null;
}

function defaultBranchFromGitHub(repo: string | null, cwd: string): string | null {
  if (!repo) return null;
  const branch = safeExec("gh", ["api", `repos/${repo}`, "--jq", ".default_branch"], cwd)?.trim();
  return branch && branch !== "null" ? branch : null;
}

// Local Git metadata is evidence only when the checkout still belongs to the
// pinned repository. A removed directory falls back to an unrelated cwd (home),
// and a reused path can hold a different repository; neither may decide
// eligibility for the pinned repository.
function checkoutBelongsToRepo(cwd: string, repo: string | null): boolean {
  if (!repo) return false;
  const local = gitContext(cwd).repo;
  return local !== null && local.toLowerCase() === repo.toLowerCase();
}

function branchIsNonDefault(
  repo: string | null,
  branch: string | null,
  cwd: string,
  useLocalEvidence: boolean,
): boolean {
  if (!branch) return false;
  const defaultBranch = (useLocalEvidence ? defaultBranchFromGit(cwd) : null) ?? defaultBranchFromGitHub(repo, cwd);
  return defaultBranch !== null && defaultBranch !== branch;
}

// Linked-worktree status is observed once, from the checkout that first
// supplied the session's pinned repo, branch and head. A later checkout at the
// same path, even one with the same origin, is a different checkout and must
// not change whether the historical session is eligible.
function eligibleForPullRequest(
  cwd: string,
  repo: string | null,
  branch: string | null,
  directoryExists: boolean,
  pinnedLinkedWorktree: boolean,
): boolean {
  const useLocalEvidence = directoryExists && checkoutBelongsToRepo(cwd, repo);
  if (pinnedLinkedWorktree) return true;
  return branchIsNonDefault(repo, branch, cwd, useLocalEvidence);
}

function linkAttempt(
  marker: SessionMarker,
  pr: PRInfo | null,
  previous: AttemptRecord | undefined,
  cwd: string,
): Pick<
  AttemptRecord,
  | "prNumber"
  | "issueNumbers"
  | "issueStates"
  | "reopenedIssueNumbers"
  | "correctivePullRequestNumbers"
  | "prState"
  | "prMergedAt"
> {
  const prior =
    previous !== undefined &&
    (previous.repo ?? null) === marker.repo &&
    (pr === null || (previous.prNumber ?? null) === pr.number)
      ? previous
      : undefined;
  const issueNumbers = pr
    ? (pr.closingIssuesReferences ?? [])
        .map((issue) => issue.number)
        .filter((number): number is number => typeof number === "number")
        .sort((a, b) => a - b)
    : prior?.issueNumbers ?? [];

  const issueStates: Record<string, string> = {};
  if (marker.repo) {
    for (const issueNumber of issueNumbers) {
      const state = safeExec("gh", ["issue", "view", String(issueNumber), "--repo", marker.repo, "--json", "state", "--jq", ".state"], cwd);
      if (state) issueStates[String(issueNumber)] = state;
    }
  }
  const reopenedIssueNumbers = issueNumbers.filter((number) =>
    prior?.issueStates?.[String(number)] === "CLOSED" && issueStates[String(number)] === "OPEN",
  );
  const correctivePullRequestNumbers = pr && marker.repo
    ? [...parseCorrectivePullRequestReferences(pr.body ?? "", marker.repo), ...(pr.comments ?? []).flatMap((comment) => parseCorrectivePullRequestReferences(comment.body ?? "", marker.repo!))]
    : prior?.correctivePullRequestNumbers ?? [];
  return {
    prNumber: pr?.number ?? prior?.prNumber ?? null,
    issueNumbers,
    issueStates: Object.keys(issueStates).length ? issueStates : prior?.issueStates ?? {},
    reopenedIssueNumbers: [...new Set([...(prior?.reopenedIssueNumbers ?? []), ...reopenedIssueNumbers])],
    correctivePullRequestNumbers: [...new Set(correctivePullRequestNumbers)].sort(),
    prState: pr?.state ?? prior?.prState ?? null,
    prMergedAt: pr?.mergedAt ?? prior?.prMergedAt ?? null,
  };
}

// Resolve the session's own checkout root, including when it is a subdirectory
// or a nested Git repository, and compare it to the marked checkout root.
function sameCheckout(directory: string, markedRoot: string): boolean {
  const root = safeExec("git", ["rev-parse", "--show-toplevel"], directory);
  if (!root) return false;
  try {
    return realpathSync(root) === realpathSync(markedRoot);
  } catch {
    return false;
  }
}

// The commit a reviewer session reviewed, from the checkout its role marker
// observed when it was marked. The marker counts only when the session's
// directory belongs to that repository and checkout. Otherwise, or when the marker
// observed no commit, the reviewed commit is not established and the session
// keeps no branch or head, so it stays unlinked rather than taking whatever the
// checkout holds at its first sync.
function reviewedCommit(
  marker: OpenCodeRoleMarker | undefined,
  directory: string,
  current: Pick<SessionMarker, "repo" | "branch" | "headSha">,
): Pick<SessionMarker, "repo" | "branch" | "headSha"> {
  const unknown = { repo: current.repo, branch: null, headSha: null };
  if (!marker || typeof marker.headSha !== "string" || !marker.headSha || typeof marker.repo !== "string" || !marker.repo) return unknown;
  if (!directory || !marker.gitRoot || !sameCheckout(directory, marker.gitRoot) ||
    !checkoutBelongsToRepo(directory, marker.repo)) return unknown;
  return { repo: marker.repo, branch: marker.branch ?? null, headSha: marker.headSha };
}

function opencodeAttempt(
  session: OpenCodeSessionMetadata,
  previous: AttemptRecord | undefined,
  role: SessionRole,
  roleMarker?: OpenCodeRoleMarker,
): { attempt: AttemptRecord; pr: PRInfo | null } {
  const summary = summarizeOpenCodeSession(session);
  const directory = session.directory;
  const directoryExists = directory.length > 0 && existsSync(directory);
  let git: Pick<SessionMarker, "repo" | "branch" | "headSha"> = { repo: null, branch: null, headSha: null };
  // null: not observed (directory absent at first sync, or a record written
  // before this field existed). Treated as no linked-worktree evidence.
  let pinnedLinkedWorktree: boolean | null = null;
  if (previous) {
    git = {
      repo: previous.repo ?? null,
      branch: previous.branch ?? null,
      headSha: previous.headSha ?? null,
    };
    pinnedLinkedWorktree = previous.linkedWorktree ?? null;
  } else if (directoryExists) {
    git = gitContext(directory);
    pinnedLinkedWorktree = git.repo !== null ? linkedWorktree(directory) : null;
  }
  // A reviewer's commit comes from its role marker when it is first recorded as
  // a reviewer, including a session synced earlier as an implementer and marked
  // later, whose pinned head was only what its checkout held at that sync.
  if (role === "reviewer" && previous?.role !== "reviewer") git = reviewedCommit(roleMarker, directory, git);
  const marker: Omit<SessionMarker, "role"> = {
    version: 1,
    sessionId: session.sessionId,
    cwd: directoryExists ? directory : previous?.cwd ?? directory,
    projectDir: null,
    configuredModel: null,
    firstSeenAt: new Date(session.timeCreated ?? session.timeUpdated ?? 0).toISOString(),
    ...git,
  };
  const cwd = markerExecCwd(marker);
  let pr: PRInfo | null = null;
  const useLocalEvidence = directoryExists && checkoutBelongsToRepo(cwd, marker.repo);
  // A session marked as a reviewer after it was recorded as an implementer
  // loses the link it got by branch, and is linked again by exact head.
  if (role === "reviewer" && previous && previous.role !== "reviewer") previous = { ...previous, prNumber: null, prState: null, prMergedAt: null, issueNumbers: [], issueStates: {}, reopenedIssueNumbers: [], correctivePullRequestNumbers: [] };
  if (previous && previous.repo && previous.prNumber !== null) {
    pr = prView(previous.repo, previous.prNumber, cwd);
  } else if (!previous || previous.prNumber === null) {
    if (role === "reviewer") {
      pr = findPr(marker, { reviewer: true, useLocalEvidence });
    } else if (eligibleForPullRequest(cwd, marker.repo, marker.branch, directoryExists, pinnedLinkedWorktree === true)) {
      pr = findPr(marker, { useLocalEvidence });
    }
  }
  const linkage = linkAttempt(marker, pr, previous, cwd);
  return {
    attempt: {
      ...marker,
      ...summary,
      harness: "opencode",
      harnessVersion: session.version,
      ...(role === "reviewer" ? { role: "reviewer" as const } : {}),
      linkedWorktree: pinnedLinkedWorktree,
      capturedAt: marker.firstSeenAt,
      ...linkage,
    },
    pr,
  };
}

// A session marked as a reviewer makes its subagent sessions reviewers too.
// An explicit implementer marker stops the walk. With no marker in the chain,
// a record that was a reviewer stays one. The marker that decided the role is
// returned too, so a subagent takes its reviewed commit from its marked parent.
function openCodeRole(
  sessionId: string,
  parents: Map<string, string | null>,
  markers: Map<string, OpenCodeRoleMarker>,
  previous: AttemptRecord | undefined,
): { role: SessionRole; marker?: OpenCodeRoleMarker } {
  let current: string | null = sessionId;
  const visited = new Set<string>();
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const marked = markers.get(current);
    if (marked) return { role: marked.role, marker: marked };
    current = parents.get(current) ?? null;
  }
  return { role: previous?.role === "reviewer" ? "reviewer" : "implementer" };
}

function codexAttempt(marker: CodexMarker, previous: AttemptRecord | undefined): { attempt: AttemptRecord; pr: PRInfo | null } | null {
  let text: string;
  let modified: Date;
  try {
    text = readFileSync(marker.logPath, "utf8");
    modified = statSync(marker.logPath).mtime;
  } catch {
    return null;
  }
  const summary = summarizeCodexLog(text);
  // The log now holds another review (the path was reused), so it says nothing
  // about this one.
  if (summary.threadId !== marker.threadId) return null;
  const firstAt = marker.startedAt ?? marker.firstSeenAt;
  const lastAt = modified.toISOString();
  const wall = Math.round((Date.parse(lastAt) - Date.parse(firstAt)) / 1000);
  const sessionMarker: SessionMarker = {
    version: 1,
    sessionId: marker.threadId,
    cwd: marker.cwd,
    projectDir: null,
    configuredModel: marker.configuredModel,
    firstSeenAt: marker.firstSeenAt,
    repo: marker.repo,
    branch: marker.branch,
    headSha: marker.headSha,
  };
  const cwd = markerExecCwd(sessionMarker);
  const pr = previous && previous.repo && previous.prNumber !== null
    ? prView(previous.repo, previous.prNumber, cwd)
    : findPr(sessionMarker, { reviewer: true });
  const unknown = { status: "unknown" } as const;
  return {
    attempt: {
      ...sessionMarker,
      observedModel: unknown,
      observedProvider: unknown,
      observedReasoningEffort: unknown,
      // The Codex log is read for token usage only; messages and tool calls
      // are not counted.
      assistantMessages: 0,
      toolCalls: 0,
      subagentCalls: 0,
      firstAt,
      lastAt,
      wallSeconds: wall >= 0 ? wall : null,
      contextPromptTokens: null,
      lastStepCompletionTokens: null,
      contextTotalTokens: null,
      recordedCost: null,
      successful: null,
      skills: [],
      harness: "codex",
      harnessVersion: null,
      role: "reviewer",
      codexMarkerId: marker.markerId,
      configuredProvider: marker.configuredProvider,
      configuredEffort: marker.configuredEffort,
      parentSessionId: null,
      activeSeconds: null,
      toolErrors: 0,
      compactionCount: 0,
      operatorMessages: null,
      cumulativeInputTokens: summary.cumulativeInputTokens,
      cumulativeOutputTokens: summary.cumulativeOutputTokens,
      cumulativeReasoningTokens: summary.cumulativeReasoningTokens,
      cumulativeCacheReadTokens: summary.cumulativeCacheReadTokens,
      cumulativeCacheWriteTokens: summary.cumulativeCacheWriteTokens,
      capturedAt: marker.firstSeenAt,
      ...linkAttempt(sessionMarker, pr, previous, cwd),
    } as AttemptRecord,
    pr,
  };
}

type SyncResult = { attempts: AttemptRecord[]; reviews: ReviewEvent[]; reviewSessions: AttemptRecord[] };
type ReviewerPolicy = { status: "trusted"; logins: Set<string> } | { status: "failed"; reason: "lookup" | "malformed" | "empty" };

function readReviewerPolicy(repo: string): ReviewerPolicy {
  const result = spawnSync("gh", ["api", `repos/${repo}/actions/variables?per_page=100`, "--paginate", "--slurp"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_SUBPROCESS_OUTPUT_BYTES,
  });
  if (result.status !== 0) return { status: "failed", reason: "lookup" };

  const malformed = { status: "failed", reason: "malformed" } as const;
  try {
    const pages = JSON.parse(result.stdout) as Array<{ total_count: number; variables: Array<{ name: string; value: string }> }>;
    if (!Array.isArray(pages) || pages.length === 0) return malformed;
    const total = pages[0]?.total_count;
    if (!Number.isSafeInteger(total) || total < 0) return malformed;

    const names = new Set<string>();
    let value: string | undefined;
    for (const page of pages) {
      if (page?.total_count !== total || !Array.isArray(page.variables)) return malformed;
      for (const variable of page.variables) {
        if (typeof variable?.name !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(variable.name) || typeof variable.value !== "string") return malformed;
        const name = variable.name.toUpperCase();
        if (names.has(name)) return malformed;
        names.add(name);
        if (name === "TRACER_REVIEWER_LOGINS") value = variable.value;
      }
    }
    if (names.size !== total) return malformed;
    if (value === undefined) return { status: "trusted", logins: new Set(["ptstory"]) };

    const logins = new Set(value.split(",").map((login) => login.trim().toLowerCase()).filter(Boolean));
    return logins.size > 0 ? { status: "trusted", logins } : { status: "failed", reason: "empty" };
  } catch {
    return malformed;
  }
}

function sync(): SyncResult {
  const crush = crushExecutable();
  mkdirSync(MARKERS_DIR, { recursive: true });
  const previousAttempts = new Map(
    [...readJsonl<AttemptRecord>(ATTEMPTS_PATH), ...readJsonl<AttemptRecord>(REVIEW_SESSIONS_PATH)].map((record) => {
      const normalized = normalizeAttempt(record);
      return [`${normalized.harness}:${normalized.sessionId}`, normalized];
    }),
  );
  const previousCodexByMarker = new Map(
    [...previousAttempts.values()]
      .filter((record) => record.harness === "codex" && record.codexMarkerId)
      .map((record) => [record.codexMarkerId!, record]),
  );
  const previousReviews = readJsonl<ReviewEvent>(REVIEWS_PATH);
  const previousAllowanceObservations = readJsonl<AllowanceObservation>(ALLOWANCE_PATH);
  const markers = readdirSync(MARKERS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(MARKERS_DIR, name), "utf8")) as SessionMarker);

  const attemptsOnly = process.env.TRACER_REVIEWER_LOGINS === "";
  const policies = new Map<string, ReviewerPolicy>();
  const reviewerPolicy = (repo: string): ReviewerPolicy => {
    const key = repo.toLowerCase();
    const cached = policies.get(key);
    if (cached) return cached;
    const policy = readReviewerPolicy(repo);
    policies.set(key, policy);
    if (policy.status === "failed") {
      process.stderr.write(`warning: could not resolve TRACER_REVIEWER_LOGINS for ${repo} (${policy.reason}); preserving prior review telemetry for that repository\n`);
    }
    return policy;
  };
  const attempts: AttemptRecord[] = [];
  const reviewsByPr = new Map<string, ReviewEvent[]>();
  for (const review of previousReviews) {
    const key = `${review.repo}#${review.prNumber}`;
    const list = reviewsByPr.get(key) ?? [];
    list.push(review);
    reviewsByPr.set(key, list);
  }
  const recordReviews = (repo: string | null, pr: PRInfo | null): void => {
    if (attemptsOnly || !repo || !pr) return;
    const policy = reviewerPolicy(repo);
    if (policy.status === "failed") return;
    const key = `${repo}#${pr.number}`;
    reviewsByPr.set(key, reviewEvents(repo, pr.number, pr.comments ?? [], policy.logins));
  };

  const seenAttemptKeys = new Set<string>();
  let unreadableCrushSessions = 0;
  for (const marker of markers) {
    const crushKey = `crush:${marker.sessionId}`;
    seenAttemptKeys.add(crushKey);
    const result = readCrushSession(crush, marker.sessionId, markerExecCwd(marker));
    if (!result.ok) {
      unreadableCrushSessions += 1;
      const previous = previousAttempts.get(crushKey);
      if (previous) attempts.push(previous);
      process.stderr.write(`warning: could not read Crush session ${marker.sessionId} in ${marker.cwd}: ${result.reason}\n`);
      continue;
    }

    const session = result.session;
    const metrics = allowlistedSessionFields(session, marker.configuredModel);
    const reviewer = marker.role === "reviewer";
    const useLocalEvidence = existsSync(marker.cwd) && checkoutBelongsToRepo(marker.cwd, marker.repo);
    const pr = findPr(marker, { reviewer, useLocalEvidence });
    const previous = previousAttempts.get(crushKey);
    const linkage = linkAttempt(marker, pr, previous, markerExecCwd(marker));
    const { role: _markerRole, ...markerFields } = marker;
    attempts.push({
      ...markerFields,
      ...metrics,
      harness: "crush",
      harnessVersion: null,
      ...(reviewer ? { role: "reviewer" as const } : {}),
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
      capturedAt: marker.firstSeenAt,
      ...linkage,
    });
    recordReviews(marker.repo, pr);
  }

  const preservePreviousOpenCode = (): void => {
    for (const [key, record] of previousAttempts) {
      if (record.harness !== "opencode" || seenAttemptKeys.has(key)) continue;
      seenAttemptKeys.add(key);
      attempts.push(record);
    }
  };
  const opencodeRoles = new Map(
    readMarkerDirectory<OpenCodeRoleMarker>(OPENCODE_ROLE_DIR)
      .filter((marker) => typeof marker.sessionId === "string" && isSessionRole(marker.role))
      .map((marker) => [marker.sessionId, marker]),
  );
  const opencodeRead = readOpenCodeStore(defaultOpenCodeStorePath());
  if (opencodeRead.status === "ok") {
    const parents = new Map(opencodeRead.sessions.map((session) => [session.sessionId, session.parentSessionId]));
    for (const session of opencodeRead.sessions) {
      const key = `opencode:${session.sessionId}`;
      if (seenAttemptKeys.has(key)) continue;
      seenAttemptKeys.add(key);
      const previous = previousAttempts.get(key);
      const { role, marker } = openCodeRole(session.sessionId, parents, opencodeRoles, previous);
      const { attempt, pr } = opencodeAttempt(session, previous, role, marker);
      attempts.push(attempt);
      recordReviews(attempt.repo, pr);
    }
    preservePreviousOpenCode();
  } else if (opencodeRead.status === "error") {
    const preserved = [...previousAttempts.values()].filter((record) => record.harness === "opencode");
    process.stderr.write(
      `warning: OpenCode store ${opencodeRead.problem}; preserving ${preserved.length} earlier OpenCode record(s)\n`,
    );
    preservePreviousOpenCode();
  } else {
    preservePreviousOpenCode();
  }

  for (const marker of readMarkerDirectory<CodexMarker>(CODEX_MARKERS_DIR)) {
    if (marker.harness !== "codex" || marker.role !== "reviewer" || typeof marker.markerId !== "string") continue;
    const previous = previousCodexByMarker.get(marker.markerId);
    const result = codexAttempt(marker, previous);
    if (!result) {
      if (previous) attempts.push(previous);
      else warn(`could not read Codex log ${marker.logPath}, or it now holds another review`);
      continue;
    }
    const key = `codex:${result.attempt.sessionId}`;
    if (seenAttemptKeys.has(key)) continue;
    seenAttemptKeys.add(key);
    attempts.push(result.attempt);
    recordReviews(result.attempt.repo, result.pr);
  }

  if (attemptsOnly) {
    process.stderr.write(
      "warning: TRACER_REVIEWER_LOGINS is empty; preserving prior review telemetry and syncing attempts only\n",
    );
  }

  attempts.sort((a, b) =>
    (a.firstAt ?? a.firstSeenAt).localeCompare(b.firstAt ?? b.firstSeenAt) ||
    a.sessionId.localeCompare(b.sessionId) || a.harness.localeCompare(b.harness),
  );
  const reviews = [...reviewsByPr.values()]
    .flat()
    .sort((a, b) => a.commentedAt.localeCompare(b.commentedAt));
  const implementers = attempts.filter((attempt) => attempt.role !== "reviewer");
  const reviewSessions = attempts.filter((attempt) => attempt.role === "reviewer");

  writeJsonl(ATTEMPTS_PATH, implementers);
  writeJsonl(REVIEWS_PATH, reviews);
  writeJsonl(REVIEW_SESSIONS_PATH, reviewSessions);
  writeJsonl(ALLOWANCE_PATH, previousAllowanceObservations);

  const reviewerNote = reviewSessions.length ? `, ${reviewSessions.length} reviewer session(s)` : "";
  process.stdout.write(
    `Synced ${implementers.length} attempt(s), ${reviews.length} Review Gate event(s)${reviewerNote}.\n`,
  );
  if (unreadableCrushSessions > 0) {
    process.stdout.write(`Unreadable sessions: ${unreadableCrushSessions}\n`);
  }
  return { attempts: implementers, reviews: reviews.map(normalizeReviewEvent), reviewSessions };
}

function number(value: number | null): string {
  return value === null ? "-" : Math.round(value).toLocaleString("en-US");
}

function money(value: number | null): string {
  return value === null ? "-" : `$${value.toFixed(3)}`;
}

export function report(args: string[]): void {
  const shouldSync = !args.includes("--no-sync");
  const data: SyncResult = shouldSync
    ? sync()
    : {
        attempts: readJsonl<AttemptRecord>(ATTEMPTS_PATH),
        reviews: readJsonl<ReviewEvent>(REVIEWS_PATH).map(normalizeReviewEvent),
        reviewSessions: readJsonl<AttemptRecord>(REVIEW_SESSIONS_PATH).map(normalizeAttempt),
      };
  const lifecycles = buildTaskLifecycle(data.attempts, data.reviews);
  const unsuccessful = unsuccessfulSessionSummary(data.attempts);
  const sessions = summarizeAttemptSessions(data.attempts);
  const reviewsByReviewer = summarizeReviewsByReviewer(data.reviews, data.reviewSessions);

  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ lifecycles, unsuccessfulSessions: unsuccessful, sessions, reviewSessions: data.reviewSessions, reviewsByReviewer }, null, 2)}\n`);
    return;
  }

  const gateAccepted = lifecycles.filter((task) => task.gateAccepted);
  const merged = lifecycles.filter((task) => task.merged);
  const repairs = lifecycles.reduce((sum, task) => sum + task.repairAttempts, 0);
  const escalations = lifecycles.filter((task) => task.escalated).length;
  const uncertainTransitions = lifecycles.reduce((sum, task) => sum + task.attempts.filter((attempt) => attempt.phase === "uncertain").length, 0);
  const reopened = [...new Set(lifecycles.flatMap((task) => task.reopenedIssueNumbers))];
  const corrective = [...new Set(lifecycles.flatMap((task) => task.correctivePullRequestNumbers))];

  process.stdout.write("Local agent telemetry\n\n");
  process.stdout.write(`PR lifecycles observed:       ${lifecycles.length}\n`);
  process.stdout.write(`Gate accepted:               ${gateAccepted.length}\n`);
  process.stdout.write(`PRs merged:                  ${merged.length}\n`);
  process.stdout.write(`Unsuccessful sessions:       ${unsuccessful.total}\n`);
  process.stdout.write(`Unlinked unsuccessful:       ${unsuccessful.unlinked}\n`);
  process.stdout.write(`Repair attempts:             ${repairs}\n`);
  process.stdout.write(`Escalated lifecycles:        ${escalations}\n`);
  process.stdout.write(`Uncertain transitions:       ${uncertainTransitions}\n`);
  process.stdout.write(`Reopened issues:             ${reopened.length}\n`);
  process.stdout.write(`Linked corrective PRs:       ${corrective.length}\n`);
  process.stdout.write(`Median final context:        ${number(median(gateAccepted.map((task) => task.finalContextTokens).filter((value): value is number => value !== null)))} tokens\n`);
  process.stdout.write(`Median recorded model cost:  ${money(median(gateAccepted.map((task) => task.totalRecordedCost).filter((value): value is number => value !== null)))}\n`);
  process.stdout.write(`Median review rounds:        ${number(median(gateAccepted.map((task) => task.reviewRounds)))}\n`);
  const allowanceObservations = readJsonl<AllowanceObservation>(ALLOWANCE_PATH);
  const attributableObservations = attributableAllowanceObservations(allowanceObservations);
  process.stdout.write(`Account-level allowance observations: ${allowanceObservations.length}\n`);
  process.stdout.write(`Attributable allowance observations: ${attributableObservations.length}\n`);
  const formatCounts = (counts: Record<string, number>): string => {
    const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
    return entries.length ? entries.map(([key, value]) => `${key}=${value}`).join(", ") : "-";
  };
  process.stdout.write(`Sessions by harness:         ${formatCounts(sessions.byHarness)}\n`);
  process.stdout.write(`Sessions without linked PR:  ${sessions.withoutLinkedPr}\n`);
  process.stdout.write(`Observed effort:             ${formatCounts(sessions.efforts)}\n`);

  if (lifecycles.length) writeLifecycleTable(lifecycles, data.reviews);
  writeReviewerSection(data, reviewsByReviewer);
}

function writeLifecycleTable(lifecycles: ReturnType<typeof buildTaskLifecycle>, reviews: ReviewEvent[]): void {
  process.stdout.write("\nrepo#pr                                      gate       merged     unsuccessful repair escalation reviews cost\n");
  for (const task of lifecycles) {
    process.stdout.write(
      `${(`${task.repo}#${task.prNumber}`).padEnd(44)} ${String(task.gateAccepted).padEnd(10)} ${String(task.merged).padEnd(10)} ` +
      `${String(task.unsuccessfulSessions).padEnd(12)} ${String(task.repairAttempts).padEnd(6)} ${String(task.escalated).padEnd(10)} ` +
      `${String(task.reviewRounds).padEnd(7)} ${money(task.totalRecordedCost)}\n`,
    );
  }

  const blockingCounts = new Map<string, number>();
  for (const review of reviews) {
    if (review.verdict !== "needs-fix") continue;
    for (const path of review.blockingSet) {
      blockingCounts.set(path, (blockingCounts.get(path) ?? 0) + 1);
    }
  }
  const topBlocking = [...blockingCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (topBlocking.length) {
    process.stdout.write("\nMost frequent blocking paths\n");
    for (const [path, count] of topBlocking) process.stdout.write(`  ${String(count).padStart(3)}  ${path}\n`);
  }
}

// Shown only when there is reviewer evidence: a marked reviewer session, or a
// verdict that names any part of its reviewer. Reports without either are
// unchanged.
function writeReviewerSection(data: SyncResult, rows: ReturnType<typeof summarizeReviewsByReviewer>): void {
  const namedReviewer = data.reviews.some((review) =>
    [review.reviewer.provider, review.reviewer.model, review.reviewer.effort, review.reviewer.surface].some((part) => part !== "unknown"),
  );
  if (!data.reviewSessions.length && !namedReviewer) return;
  const linked = new Set(joinReviewSessions(data.reviews, data.reviewSessions).map((entry) => entry.session).filter(Boolean));
  process.stdout.write("\nReviews by reviewer\n");
  process.stdout.write(`${"provider / model / effort".padEnd(48)} reviews linked cost              wall       verdicts\n`);
  for (const row of rows) {
    const cost = row.recordedCost === null ? "unknown" : `${money(row.recordedCost)} (${row.costKnownReviews}/${row.reviews})`;
    const wall = row.wallSeconds === null ? "unknown" : `${number(row.wallSeconds)}s`;
    const verdicts = Object.entries(row.verdicts).map(([verdict, count]) => `${verdict}=${count}`).join(", ");
    process.stdout.write(
      `${`${row.provider} / ${row.model} / ${row.effort}`.padEnd(48)} ${String(row.reviews).padEnd(7)} ` +
      `${`${row.linkedSessions}/${row.reviews}`.padEnd(6)} ${cost.padEnd(17)} ${wall.padEnd(10)} ${verdicts}\n`,
    );
  }
  // Subagent sessions never own a verdict, so only top-level reviewer sessions count here.
  const topLevel = data.reviewSessions.filter((session) => !isSubagentSession(session));
  process.stdout.write(`Reviewer sessions without a joined verdict: ${topLevel.length - linked.size}\n`);
}

function help(): never {
  process.stderr.write(
    [
      "usage:",
      "  model-telemetry.ts mark [--session ID] [--cwd PATH] [--role implementer|reviewer]",
      "  model-telemetry.ts mark --harness opencode --session ID --role implementer|reviewer [--cwd PATH]",
      "  model-telemetry.ts mark --harness codex --role reviewer --codex-log PATH [--cwd PATH] [--started-at ISO] [--provider NAME] [--model NAME] [--effort NAME]",
      "  model-telemetry.ts sync",
      "  model-telemetry.ts report [--no-sync] [--json]",
      "  model-telemetry.ts allowance add --value N --unit NAME --period-start ISO --reset-boundary ISO --batch ID [--period-end ISO] [--contaminated]",
      "",
      `state root: ${ROOT}`,
      "",
    ].join("\n"),
  );
  process.exit(2);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "mark") mark(args);
  else if (command === "sync") sync();
  else if (command === "report") report(args);
  else if (command === "allowance" && args[0] === "add") writeAllowanceObservation(args.slice(1));
  else help();
}
