import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { countCorrectiveRounds, evaluateReviewGateEligibility, type CorrectiveReview, type EligibilityDecision } from "../lib/review-gate-eligibility";
import { parseGateComment, parseGateReviewMetadata, type Comment } from "../lib/verdict";

type WatcherConfig = {
  repositories: string[];
  reviewer_logins: string[];
  refresh_interval_seconds: number;
};

type PullRequest = {
  number: number;
  state: "OPEN" | "CLOSED";
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  labels: { name: string }[];
  closingIssuesReferences: { number: number }[];
};

type GithubComment = { id?: number; user: { login: string } | null; body: string; created_at: string; updated_at?: string; html_url?: string };
type IssueMetadata = {
  state: string;
  title: string;
  body: string;
  labels: { name: string }[];
};
type NotificationCandidate = { key: string; title: string; body: string; verdict: "needs-fix" | "needs-human" };
type NotificationState = { notified: string[]; dispatched?: string[] };
type HerdrWorktree = { repo_root: string; checkout_path: string; repo_key: string; repo_name: string };
type HerdrWorkspace = { workspace_id?: string; worktree?: HerdrWorktree | null };
type HerdrPane = { pane_id?: string; workspace_id?: string; cwd?: string | null; label?: string | null };
type HerdrAgent = { pane_id?: string; workspace_id?: string; cwd?: string | null; agent?: string | null; agent_status?: string; launch_pending?: boolean };
type HerdrWorktreeEntry = { path: string; branch: string; workspaceId: string };
type HerdrSnapshot = { protocol: number; workspaces: HerdrWorkspace[]; panes: HerdrPane[]; agents: HerdrAgent[] };
type DispatchTarget = { workspaceId: string; checkoutPath: string; paneId: string };
type DispatchDependencies = { snapshot: HerdrSnapshot; state: NotificationState; paused: Set<string> };
type ReviewMetadata = { blockingTargets: string[] | null; rebaseline: boolean };
type HistoricalReview = { commentedAt: string; headSha: string; metadata: ReviewMetadata };
type HerdrEvent = { event?: string; data?: { type?: string } };
type CommandResult = { status: number; stdout: string; stderr: string };
type CommandRunner = (executable: string, args: string[]) => CommandResult;
type Logger = (message: string) => void;
type WatcherDependencies = {
  commandRunner?: CommandRunner;
  snapshot?: () => Promise<HerdrSnapshot>;
  waitForEvent?: (timeoutMs: number) => Promise<HerdrEvent | null>;
  logger?: Logger;
  pause?: (milliseconds: number) => Promise<void>;
  pluginEnabled?: () => boolean;
};

const DEFAULT_REFRESH_INTERVAL_SECONDS = 60;
const MIN_REFRESH_INTERVAL_SECONDS = 15;
const MAX_REFRESH_INTERVAL_SECONDS = 3600;
const STALE_LOCK_MS = 60 * 60 * 1000;
const ISSUE_HITL_LABELS = new Set(["blocked", "hitl", "needs-human", "needs-fix", "needs-info", "needs-triage", "ready-for-human"]);
const PULL_REQUEST_HITL_LABELS = new Set(["hitl", "needs-human", "needs-fix", "ready-for-human"]);
const HISTORICAL_BLOCKING_SET_REQUIRED_SINCE = Date.parse("2026-09-01T12:23:47Z");
const HERDR_PROTOCOL = 22;

function runCommand(executable: string, args: string[]): CommandResult {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error instanceof Error ? result.error.message : ""),
  };
}

function parseToml(source: string): unknown {
  return Bun.TOML.parse(source);
}

function validateConfig(value: unknown): WatcherConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Watcher configuration must be a TOML table");
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.repositories) || !record.repositories.every((repo) => typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))) {
    throw new Error("repositories must contain one or more owner/repo values");
  }
  if (record.repositories.length === 0 || new Set(record.repositories.map((repo) => repo.toLowerCase())).size !== record.repositories.length) {
    throw new Error("repositories must be non-empty and unique");
  }
  if (!Array.isArray(record.reviewer_logins) || !record.reviewer_logins.every((login) => typeof login === "string" && login.trim())) {
    throw new Error("reviewer_logins must contain one or more GitHub logins");
  }
  if (record.repositories.some((repository) => {
    const [owner, repo] = (repository as string).split("/");
    return owner.length > 39 || repo.length > 100 || owner.startsWith("-") || owner.endsWith("-") || repo.startsWith(".") || repo.endsWith(".git");
  })) throw new Error("repositories contains an invalid GitHub repository name");
  const interval = record.refresh_interval_seconds ?? DEFAULT_REFRESH_INTERVAL_SECONDS;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < MIN_REFRESH_INTERVAL_SECONDS || interval > MAX_REFRESH_INTERVAL_SECONDS) {
    throw new Error(`refresh_interval_seconds must be an integer from ${MIN_REFRESH_INTERVAL_SECONDS} to ${MAX_REFRESH_INTERVAL_SECONDS}`);
  }
  return {
    repositories: record.repositories as string[],
    reviewer_logins: [...new Set((record.reviewer_logins as string[]).map((login) => login.trim().toLowerCase()))],
    refresh_interval_seconds: interval,
  };
}

function pluginConfigDirectory(environment: NodeJS.ProcessEnv): string | null {
  if (environment.HERDR_PLUGIN_CONFIG_DIR) return environment.HERDR_PLUGIN_CONFIG_DIR;
  if (environment.HERDR_PLUGIN_ID && environment.HERDR_BIN_PATH) {
    const result = runCommand(environment.HERDR_BIN_PATH, ["plugin", "config-dir", environment.HERDR_PLUGIN_ID]);
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  }
  return null;
}

function configPath(environment: NodeJS.ProcessEnv): string {
  const pluginDirectory = pluginConfigDirectory(environment);
  if (pluginDirectory) return resolve(pluginDirectory, "config.toml");
  return resolve(environment.HOME ?? ".", ".config/herdr/tracer-review-gate-watcher/config.toml");
}

function statePath(environment: NodeJS.ProcessEnv): string {
  if (environment.HERDR_PLUGIN_STATE_DIR) return resolve(environment.HERDR_PLUGIN_STATE_DIR, "notified.json");
  return resolve(environment.XDG_STATE_HOME ?? resolve(environment.HOME ?? ".", ".local/state"), "herdr/plugins/tracer.review-gate-watcher/notified.json");
}

function configuredRepositories(environment: NodeJS.ProcessEnv): WatcherConfig {
  const configuration = loadConfig(environment);
  const reviewers = environment.TRACER_REVIEWER_LOGINS?.split(",").map((login) => login.trim().toLowerCase()).filter(Boolean);
  if (!reviewers?.length) throw new Error("TRACER_REVIEWER_LOGINS must contain at least one trusted reviewer");
  if (configuration.reviewer_logins.some((login) => !reviewers.includes(login))) {
    throw new Error("Watcher reviewer_logins must be contained in TRACER_REVIEWER_LOGINS");
  }
  return configuration;
}

function loadConfig(environment: NodeJS.ProcessEnv): WatcherConfig {
  const path = configPath(environment);
  if (!existsSync(path)) throw new Error(`Watcher config not found: ${path}`);
  return validateConfig(parseToml(readFileSync(path, "utf8")));
}

function parseJson<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`Could not parse ${label} as JSON`);
  }
}

function successfulJson<T>(commandRunner: CommandRunner, args: string[], label: string): T {
  const result = commandRunner("gh", args);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `GitHub read failed for ${label}`);
  return parseJson<T>(result.stdout, label);
}

function validatePullRequest(value: unknown, repository: string): PullRequest {
  if (!value || typeof value !== "object") throw new Error(`Open pull request response for ${repository} contained an invalid record`);
  const pr = value as Partial<PullRequest>;
  const urlRepository = typeof pr.url === "string" ? pr.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/)?.[1] : undefined;
  if (!Number.isInteger(pr.number) || (pr.state !== "OPEN" && pr.state !== "CLOSED") || typeof pr.title !== "string" || typeof pr.url !== "string" || urlRepository?.toLowerCase() !== repository.toLowerCase() ||
    typeof pr.baseRefName !== "string" || pr.baseRefName.length === 0 || typeof pr.headRefName !== "string" || pr.headRefName.length === 0 || !/^[0-9a-f]{40}$/.test(pr.headRefOid ?? "") || !Array.isArray(pr.labels) || !pr.labels.every((label) => label && typeof label.name === "string") ||
    !Array.isArray(pr.closingIssuesReferences) || !pr.closingIssuesReferences.every((issue) => issue && Number.isInteger(issue.number))) {
    throw new Error(`Open pull request response for ${repository} had incomplete identity or head data`);
  }
  return pr as PullRequest;
}

function pullRequests(repository: string, commandRunner: CommandRunner): PullRequest[] {
  const result = commandRunner("gh", ["pr", "list", "--repo", repository, "--state", "open", "--limit", "1000", "--json", "number,state,title,url,baseRefName,headRefName,headRefOid,labels,closingIssuesReferences"]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Unable to read open pull requests for ${repository}`);
  const records = parseJson<unknown>(result.stdout, `open pull requests for ${repository}`);
  if (!Array.isArray(records)) throw new Error(`Open pull request response for ${repository} was not a list`);
  return records.map((record) => validatePullRequest(record, repository)).filter((pr) => pr.state === "OPEN");
}

function pullRequest(repository: string, number: number, commandRunner: CommandRunner): PullRequest {
  const value = successfulJson<unknown>(commandRunner, ["pr", "view", String(number), "--repo", repository, "--json", "number,state,title,url,baseRefName,headRefName,headRefOid,labels,closingIssuesReferences"], `pull request #${number}`);
  return validatePullRequest(value, repository);
}

function issueMetadata(repository: string, number: number, commandRunner: CommandRunner): IssueMetadata {
  const value = successfulJson<Partial<IssueMetadata>>(commandRunner, ["issue", "view", String(number), "--repo", repository, "--json", "state,title,body,labels"], `governing issue #${number}`);
  if ((value.state !== "OPEN" && value.state !== "CLOSED") || typeof value.title !== "string" || typeof value.body !== "string" ||
    !Array.isArray(value.labels) || !value.labels.every((label) => label && typeof label.name === "string")) {
    throw new Error(`Governing issue #${number} metadata was incomplete`);
  }
  return value as IssueMetadata;
}

function reviewComments(repository: string, number: number, commandRunner: CommandRunner): Comment[] {
  const result = commandRunner("gh", ["api", `repos/${repository}/issues/${number}/comments`, "--paginate", "--slurp"]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Unable to read comments for ${repository}#${number}`);
  const pages = parseJson<unknown>(result.stdout, `comments for ${repository}#${number}`);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error(`Comment response for ${repository}#${number} was not paginated`);
  return (pages as GithubComment[][]).flatMap((page) => page.map((comment) => {
    if (!comment || typeof comment.body !== "string" || typeof comment.created_at !== "string" ||
      (comment.user !== null && (!comment.user || typeof comment.user.login !== "string"))) {
      throw new Error(`Comment response for ${repository}#${number} contained malformed data`);
    }
    return {
      author: comment.user ? { login: comment.user.login } : null,
      body: comment.body,
      createdAt: comment.created_at,
      ...(comment.id === undefined ? {} : { id: comment.id }),
      ...(comment.updated_at === undefined ? {} : { updatedAt: comment.updated_at }),
      ...(comment.html_url === undefined ? {} : { url: comment.html_url }),
    };
  }));
}

function hasHitl(labels: readonly { name: string }[], issue = false): boolean {
  const markers = issue ? ISSUE_HITL_LABELS : PULL_REQUEST_HITL_LABELS;
  return labels.some(({ name }) => markers.has(name.toLowerCase()));
}

function hasNeedsFixVerdictLabel(pr: PullRequest): boolean {
  return pr.labels.some(({ name }) => name === "gate:needs-fix");
}

function issueAutonomyDeclarations(issue: IssueMetadata): string[] {
  return [...issue.body.matchAll(/(?:^|\n)\s*autonomy\s*:\s*([^\r\n]*)/gi)].map((match) => match[1].trim().toLowerCase());
}

function governingIssueHasExplicitHitl(issue: IssueMetadata): boolean {
  return issue.labels.some(({ name }) => /^(?:hitl|needs-human|ready-for-human)$/i.test(name)) ||
    /\[(?:HITL|needs-human)\]/i.test(issue.title) ||
    issueAutonomyDeclarations(issue).some((value) => /^(?:hitl|human|needs[- ]human)$/.test(value));
}

function governingIssueIsHitl(issue: IssueMetadata): boolean {
  const autonomyDeclarations = issueAutonomyDeclarations(issue);
  return hasHitl(issue.labels, true) || governingIssueHasExplicitHitl(issue) ||
    autonomyDeclarations.length !== 1 || autonomyDeclarations[0] !== "afk-safe";
}

function correctiveReviewHistory(repository: string, pullRequestNumber: number, comments: Comment[], reviewerLogins: readonly string[], commandRunner: CommandRunner): CorrectiveReview[] {
  const historicalReviews: HistoricalReview[] = comments.reduce<HistoricalReview[]>((reviews, comment) => {
    if (!comment.author?.login || !reviewerLogins.includes(comment.author.login.toLowerCase()) || !comment.body.startsWith("## review-gate:")) return reviews;
    const parsed = parseGateComment([comment], { pullRequestNumber, trustedReviewerLogins: reviewerLogins });
    const metadata = parseGateReviewMetadata(comment.body);
    if (parsed.kind === "parsed") {
      if (metadata) {
        reviews.push({ commentedAt: parsed.verdict.commentedAt, headSha: parsed.verdict.headSha, metadata: { blockingTargets: metadata.blockingTargets, rebaseline: metadata.rebaseline } });
        return reviews;
      }
      const markerDate = Date.parse(comment.createdAt);
      if (!Number.isFinite(markerDate) || markerDate >= HISTORICAL_BLOCKING_SET_REQUIRED_SINCE) {
        throw new Error(`Trusted review-gate comment for PR #${pullRequestNumber} has no usable review metadata`);
      }
      reviews.push({ commentedAt: parsed.verdict.commentedAt, headSha: parsed.verdict.headSha, metadata: { blockingTargets: null, rebaseline: false } });
      return reviews;
    }
    if (parsed.kind === "invalid") {
      const header = comment.body.match(/^## review-gate:\s*(\S+)/)?.[1];
      const markerDate = Date.parse(comment.createdAt);
      if (header && header !== "needs-fix" && header !== "needs-human" && header !== "blocked" && header !== "merge-candidate") {
        if (Number.isFinite(markerDate) && markerDate >= HISTORICAL_BLOCKING_SET_REQUIRED_SINCE) {
          throw new Error(`Trusted review-gate comment for PR #${pullRequestNumber} is malformed`);
        }
        return reviews;
      }
      if (!Number.isFinite(markerDate) || markerDate >= HISTORICAL_BLOCKING_SET_REQUIRED_SINCE) {
        throw new Error(`Trusted review-gate comment for PR #${pullRequestNumber} is malformed`);
      }
      return reviews;
    }
    return reviews;
  }, []).sort((left, right) => left.commentedAt.localeCompare(right.commentedAt));
  const latestConforming = new Map<string, string>();
  for (const review of historicalReviews) latestConforming.set(review.headSha, review.commentedAt);
  const reviews = historicalReviews.filter((review) => latestConforming.get(review.headSha) === review.commentedAt);
  const history: CorrectiveReview[] = [];
  let previousSha: string | null = null;
  let previousTargetsKnown = true;
  for (const review of reviews) {
    if ((previousSha !== null && !review.metadata.rebaseline && !previousTargetsKnown) ||
      (review.metadata.blockingTargets === null && previousSha !== null)) {
      throw new Error(`Cannot derive corrective-round history for PR #${pullRequestNumber}: prior verdict has no blocking set`);
    }
    let changedFilesSincePrevious: string[] = [];
    if (previousSha !== null && !review.metadata.rebaseline && previousSha !== review.headSha) {
      const result = commandRunner("gh", ["api", `repos/${repository}/compare/${previousSha}...${review.headSha}`, "--paginate", "--slurp"]);
      if (result.status !== 0) throw new Error(result.stderr.trim() || `Unable to derive corrective-round history for PR #${pullRequestNumber}`);
      const pages = parseJson<{ status: string; ahead_by: number; files?: { filename: string }[] }[]>(result.stdout, `commit comparison for PR #${pullRequestNumber}`);
      const first = pages[0];
      const files = pages.flatMap((page) => page.files ?? []);
      if (!first || first.status !== "ahead" || first.ahead_by < 1 || files.length >= 300 ||
        pages.some((page) => !Array.isArray(page.files) || page.files.some((file) => typeof file.filename !== "string"))) {
        throw new Error(`Cannot derive linear corrective-round history for PR #${pullRequestNumber}`);
      }
      changedFilesSincePrevious = files.map((file) => file.filename);
    }
    history.push({ blockingTargets: review.metadata.blockingTargets ?? [], changedFilesSincePrevious, rebaseline: review.metadata.rebaseline || previousSha === null });
    previousSha = review.headSha;
    previousTargetsKnown = review.metadata.blockingTargets !== null;
  }
  return history;
}

function pullRequestDecision(repository: string, pr: PullRequest, comments: Comment[], reviewerLogins: readonly string[], commandRunner: CommandRunner, priorAttempt: import("../lib/review-gate-eligibility").AttemptState | null = null): EligibilityDecision {
  let history: CorrectiveReview[];
  try {
    history = correctiveReviewHistory(repository, pr.number, comments, reviewerLogins, commandRunner);
  } catch {
    return { kind: "stop", reason: "malformed-verdict" };
  }
  const decision = evaluateReviewGateEligibility({
    pullRequestNumber: pr.number,
    currentHeadSha: pr.headRefOid,
    currentLabels: pr.labels.map((label) => label.name),
    comments,
    trustedReviewerLogins: reviewerLogins,
    correctiveReviewHistory: history,
    priorAttempt,
    now: Date.now(),
  });
  if (decision.kind !== "notify-only" && countCorrectiveRounds(history) > 2) return { kind: "stop", reason: "circuit-breaker" };
  return decision;
}

type RequiredCheck = { context: string; appId: number | null };

function classicRequiredChecks(endpoint: string, target: string, commandRunner: CommandRunner): RequiredCheck[] {
  const protection = successfulJson<unknown>(commandRunner, ["api", endpoint], `branch protection for ${target}`);
  if (!protection || typeof protection !== "object" || Array.isArray(protection)) throw new Error(`Branch protection for ${target} was incomplete`);
  const branch = protection as { protected?: unknown; protection?: { enabled?: boolean; required_status_checks?: unknown } };
  if (branch.protected === false) return [];
  if (branch.protected !== true) throw new Error(`Branch protection for ${target} was incomplete`);
  const requiredChecks = branch.protection?.required_status_checks;
  if (branch.protection?.enabled === false || requiredChecks === null) return [];
  if (!requiredChecks || typeof requiredChecks !== "object" || Array.isArray(requiredChecks)) throw new Error(`Required check configuration for ${target} was incomplete`);
  const record = requiredChecks as { contexts?: unknown; checks?: unknown };
  if (!Array.isArray(record.contexts) || !record.contexts.every((context) => typeof context === "string") ||
    !Array.isArray(record.checks) || !record.checks.every((check) => check && typeof check === "object" && typeof (check as { context?: unknown }).context === "string" &&
      ((check as { app_id?: unknown }).app_id === null || Number.isInteger((check as { app_id?: unknown }).app_id)))) {
    throw new Error(`Required check configuration for ${target} was incomplete`);
  }
  return [
    ...(record.contexts as string[]).map((context) => ({ context, appId: null })),
    ...(record.checks as { context: string; app_id: number | null }[]).map(({ context, app_id }) => ({ context, appId: app_id === -1 ? null : app_id })),
  ];
}

function rulesetRequiredChecks(endpoint: string, target: string, commandRunner: CommandRunner): RequiredCheck[] {
  const pages = successfulJson<unknown>(commandRunner, ["api", "--paginate", "--slurp", `${endpoint}?per_page=100`], `effective rules for ${target}`);
  const incomplete = `Effective rules for ${target} were incomplete`;
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) throw new Error(incomplete);
  return pages.flat().flatMap((rule): RequiredCheck[] => {
    if (!rule || typeof rule.type !== "string" || !rule.type) throw new Error(incomplete);
    if (rule.type !== "required_status_checks") return [];
    const checks: unknown = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks) || checks.length === 0) throw new Error(incomplete);
    return checks.map((check) => {
      if (!check || typeof check.context !== "string" || !check.context.trim() ||
        (check.integration_id != null && (!Number.isInteger(check.integration_id) || (check.integration_id !== -1 && check.integration_id < 1)))) {
        throw new Error(incomplete);
      }
      return { context: check.context, appId: check.integration_id === -1 ? null : check.integration_id ?? null };
    });
  });
}

function requiredChecksPassed(repository: string, pr: PullRequest, commandRunner: CommandRunner): void {
  const target = `${repository}:${pr.baseRefName}`;
  const branch = encodeURIComponent(pr.baseRefName);
  const required = [
    ...classicRequiredChecks(`repos/${repository}/branches/${branch}`, target, commandRunner),
    ...rulesetRequiredChecks(`repos/${repository}/rules/branches/${branch}`, target, commandRunner),
  ];
  if (required.length === 0) throw new Error(`No required checks are configured for ${target}`);
  const checkRunPath = `repos/${repository}/commits/${pr.headRefOid}/check-runs?per_page=100`;
  const statusPath = `repos/${repository}/commits/${pr.headRefOid}/statuses?per_page=100`;
  const checkRunResult = commandRunner("gh", ["api", "--paginate", "--slurp", checkRunPath]);
  if (checkRunResult.status !== 0) throw new Error(checkRunResult.stderr.trim() || `Unable to read current-head check runs for ${repository}#${pr.number}`);
  const statusResult = commandRunner("gh", ["api", "--paginate", "--slurp", statusPath]);
  if (statusResult.status !== 0) throw new Error(statusResult.stderr.trim() || `Unable to read current-head commit statuses for ${repository}#${pr.number}`);
  const checkPages = parseJson<unknown>(checkRunResult.stdout, `check runs for ${repository}#${pr.number}`);
  const statusPages = parseJson<unknown>(statusResult.stdout, `commit statuses for ${repository}#${pr.number}`);
  if (!Array.isArray(checkPages) || !checkPages.every((page) => page && typeof page === "object" && Array.isArray((page as { check_runs?: unknown }).check_runs)) ||
    !Array.isArray(statusPages) || !statusPages.every(Array.isArray)) throw new Error(`Current-head check evidence for ${repository}#${pr.number} was incomplete`);
  type CheckRun = { app?: { id?: number | null }; name?: string; head_sha?: string; status?: string; conclusion?: string | null; state?: never; run_number?: number; run_attempt?: number; started_at?: string; created_at?: string };
  type CommitStatus = { context?: string; state?: string; sha?: string; created_at?: string };
  const checkRuns = (checkPages as { check_runs: CheckRun[] }[])
    .flatMap((page) => page.check_runs)
    .filter((check) => check.head_sha === pr.headRefOid)
    .sort((left, right) => (left.run_number ?? 0) - (right.run_number ?? 0) || (left.run_attempt ?? 0) - (right.run_attempt ?? 0) ||
      (left.started_at ?? left.created_at ?? "").localeCompare(right.started_at ?? right.created_at ?? ""));
  const latestCheckRuns = new Map<string, typeof checkRuns[number]>();
  for (const check of checkRuns) {
    if (typeof check.name !== "string" || typeof check.status !== "string") throw new Error(`Current-head check run for ${repository}#${pr.number} was incomplete`);
    latestCheckRuns.set(`${check.app?.id ?? ""}:${check.name}`, check);
  }
  const statuses = (statusPages as CommitStatus[][]).flat()
    .filter((status) => status.sha === pr.headRefOid)
    .sort((left, right) => (left.created_at ?? "").localeCompare(right.created_at ?? ""));
  const latestStatuses = new Map<string, typeof statuses[number]>();
  for (const status of statuses) {
    if (typeof status.context !== "string" || typeof status.state !== "string") throw new Error(`Current-head commit status for ${repository}#${pr.number} was incomplete`);
    latestStatuses.set(status.context, status);
  }
  const evidenceFor = (context: string, appId?: number | null): (CheckRun | CommitStatus)[] => [
    ...[...latestCheckRuns.values()].filter((check) => check.name === context && (appId === undefined || appId === null || check.app?.id === appId)),
    ...(appId === undefined || appId === null ? [latestStatuses.get(context)].filter((status) => status !== undefined) : []),
  ];
  for (const { context, appId } of required) {
    const matching = evidenceFor(context, appId);
    if (matching.length === 0 || matching.some((check) => "conclusion" in check
      ? check.status !== "completed" || check.conclusion !== "success"
      : check.state !== "success")) {
      throw new Error(`Required check ${context} is missing, pending, or unsuccessful for ${repository}#${pr.number} at ${pr.headRefOid}`);
    }
  }
}

function notificationCandidate(repository: string, pr: PullRequest, decision: EligibilityDecision): NotificationCandidate | null {
  if (decision.kind === "dispatch") {
    return { key: dispatchIdentity(repository, pr), title: `Review Gate needs a fix: ${repository}#${pr.number}`, body: `${pr.url}\nDispatching from-pr-review in the owning Herdr workspace.`, verdict: "needs-fix" };
  }
  if (decision.kind === "notify-only") {
    return { key: `${repository}#${pr.number}:${pr.headRefOid}:needs-human`, title: `Review Gate needs human input: ${repository}#${pr.number}`, body: `${pr.url}\nNext action: ${decision.nextAction}`, verdict: "needs-human" };
  }
  return null;
}

function readNotificationState(path: string): NotificationState {
  if (!existsSync(path)) return { notified: [], dispatched: [] };
  const value = parseJson<Partial<NotificationState>>(readFileSync(path, "utf8"), "notification state");
  if (!Array.isArray(value.notified) || !value.notified.every((key) => typeof key === "string") ||
    (value.dispatched !== undefined && (!Array.isArray(value.dispatched) || !value.dispatched.every((key) => typeof key === "string")))) {
    throw new Error("Notification state file is malformed");
  }
  return { notified: [...new Set(value.notified)], dispatched: [...new Set(value.dispatched ?? [])] };
}

function writeNotificationState(path: string, state: NotificationState): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify({ notified: [...new Set(state.notified)], dispatched: [...new Set(state.dispatched ?? [])] }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, path);
}

function writeNotificationStateForEnvironment(environment: NodeJS.ProcessEnv, state: NotificationState): void {
  writeNotificationState(statePath(environment), state);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withStateLock<T>(path: string, action: () => T | Promise<T>): Promise<T | null> {
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let lock: number;
  try {
    lock = openSync(lockPath, "wx", 0o600);
  } catch {
    try {
      const age = Date.now() - statSync(lockPath).mtimeMs;
      const owner = Number(readFileSync(lockPath, "utf8"));
      if (age < STALE_LOCK_MS || (Number.isInteger(owner) && owner > 0 && processExists(owner))) return null;
      unlinkSync(lockPath);
      lock = openSync(lockPath, "wx", 0o600);
    } catch {
      return null;
    }
  }
  try {
    writeFileSync(lock, String(process.pid));
    return await action();
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

function pluginIsEnabled(environment: NodeJS.ProcessEnv, commandRunner: CommandRunner): boolean {
  const executable = environment.HERDR_BIN_PATH ?? "herdr";
  const pluginId = environment.HERDR_PLUGIN_ID ?? "tracer.review-gate-watcher";
  const result = commandRunner(executable, ["plugin", "list", "--json"]);
  if (result.status !== 0) return false;
  const envelope = parseJson<{ result?: { plugins?: { plugin_id: string; enabled: boolean }[] } }>(result.stdout, "Herdr plugin list");
  return envelope.result?.plugins?.some((plugin) => plugin.plugin_id === pluginId && plugin.enabled) ?? false;
}

function sendNotification(candidate: NotificationCandidate, environment: NodeJS.ProcessEnv, commandRunner: CommandRunner): void {
  const executable = environment.HERDR_BIN_PATH ?? "herdr";
  const result = commandRunner(executable, ["notification", "show", candidate.title, "--body", candidate.body]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || "Herdr could not show notification");
}

function nativeBlockersClosed(repository: string, issueNumber: number, commandRunner: CommandRunner): boolean {
  const pages = successfulJson<unknown>(commandRunner, ["api", `repos/${repository}/issues/${issueNumber}/dependencies/blocked_by`, "--paginate", "--slurp"], `native blockers for issue #${issueNumber}`);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error(`Native blocker response for issue #${issueNumber} was incomplete`);
  const blockers = (pages as unknown[][]).flat();
  return blockers.every((value) => value && typeof value === "object" && (value as { state?: unknown }).state === "closed");
}

function directoryMatches(checkoutPath: string, cwd: string | null | undefined): boolean {
  if (!cwd) return false;
  const checkout = resolve(checkoutPath);
  const candidate = resolve(cwd);
  return candidate === checkout || candidate.startsWith(`${checkout}${sep}`);
}

function dispatchIdentity(repository: string, pr: PullRequest, headSha = pr.headRefOid): string {
  return `${repository}#${pr.number}:${headSha}:needs-fix`;
}

function parseHerdrWorktrees(output: string): HerdrWorktreeEntry[] {
  const value = parseJson<unknown>(output, "Herdr worktree list");
  const entries: unknown[] = [];
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      current.forEach(visit);
      return;
    }
    if (!current || typeof current !== "object") return;
    const record = current as Record<string, unknown>;
    if (typeof record.path === "string" && typeof record.branch === "string" &&
      (typeof record.open_workspace_id === "string" || typeof record.workspace_id === "string")) entries.push(record);
    Object.values(record).forEach(visit);
  };
  visit(value);
  if (!entries.length) throw new Error("Herdr worktree provenance response was incomplete");
  return entries.map((entry) => {
    const record = entry as Record<string, unknown>;
    const workspaceId = typeof record.open_workspace_id === "string" ? record.open_workspace_id : record.workspace_id as string;
    return { path: record.path as string, branch: (record.branch as string).replace(/^refs\/heads\//, ""), workspaceId };
  });
}

function containsFixerCommand(value: unknown, repository: string, pr: PullRequest): boolean {
  if (typeof value === "string") return value.includes(`from-pr-review ${pr.url}`) || value.includes(`TRACER_DISPATCH:${repository}#${pr.number}:`);
  if (Array.isArray(value)) return value.some((entry) => containsFixerCommand(entry, repository, pr));
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((entry) => containsFixerCommand(entry, repository, pr));
}

function dispatchTarget(repository: string, pr: PullRequest, snapshot: HerdrSnapshot, environment: NodeJS.ProcessEnv, commandRunner: CommandRunner): DispatchTarget {
  const executable = environment.HERDR_BIN_PATH ?? "herdr";
  const workspaceCandidates = snapshot.workspaces.filter((workspace) => {
    const worktree = workspace.worktree;
    return typeof workspace.workspace_id === "string" && workspace.workspace_id !== "" && !!worktree &&
      worktree.repo_name.toLowerCase() === repository.split("/").at(-1)?.toLowerCase();
  });
  const ownershipCandidates = workspaceCandidates.flatMap((workspace) => {
    const worktree = workspace.worktree!;
    const remote = commandRunner("git", ["-C", worktree.checkout_path, "remote", "get-url", "origin"]);
    if (remote.status !== 0) throw new Error(remote.stderr.trim() || `Could not verify repository identity for workspace ${workspace.workspace_id}`);
    if (githubRepositoryFromRemote(remote.stdout.trim()) !== repository.toLowerCase()) return [];
    const listed = commandRunner(executable, ["worktree", "list", "--cwd", worktree.repo_root]);
    if (listed.status !== 0) throw new Error(listed.stderr.trim() || "Herdr worktree provenance is unavailable");
    const provenance = parseHerdrWorktrees(listed.stdout).filter((entry) => entry.workspaceId === workspace.workspace_id &&
      entry.branch === pr.headRefName && resolve(entry.path) === resolve(worktree.checkout_path));
    if (provenance.length !== 1) return [];
    return [{ workspace, worktree, provenance: provenance[0] }];
  });
  const matchingWorkspaces = ownershipCandidates.flatMap(({ workspace, worktree, provenance }) => {
    const branch = commandRunner("git", ["-C", worktree.checkout_path, "branch", "--show-current"]);
    if (branch.status !== 0 || branch.stdout.trim() !== pr.headRefName) return [];
    const head = commandRunner("git", ["-C", worktree.checkout_path, "rev-parse", "--verify", "HEAD"]);
    if (head.status !== 0 || head.stdout.trim() !== pr.headRefOid) return [];
    const status = commandRunner("git", ["-C", worktree.checkout_path, "status", "--porcelain"]);
    if (status.status !== 0 || status.stdout.trim() !== "") return [];
    return [{ workspace, worktree, provenance }];
  });
  const provenanceMatches = matchingWorkspaces.flatMap(({ workspace, worktree }) => {
    const listed = commandRunner(executable, ["worktree", "list", "--cwd", worktree.repo_root]);
    if (listed.status !== 0) throw new Error(listed.stderr.trim() || "Herdr worktree provenance is unavailable");
    return parseHerdrWorktrees(listed.stdout).filter((entry) => entry.workspaceId === workspace.workspace_id &&
      entry.branch === pr.headRefName && resolve(entry.path) === resolve(worktree.checkout_path))
      .map(() => workspace.workspace_id);
  });
  if (provenanceMatches.length !== 1) throw new Error(`Expected exactly one open Herdr workspace for ${repository} branch ${pr.headRefName}, found ${provenanceMatches.length}`);
  const { workspace, worktree, provenance } = matchingWorkspaces[0];
  const branch = commandRunner("git", ["-C", worktree.checkout_path, "branch", "--show-current"]);
  if (branch.status !== 0 || branch.stdout.trim() !== pr.headRefName) throw new Error(`The owning checkout is not on PR branch ${pr.headRefName}`);
  const head = commandRunner("git", ["-C", worktree.checkout_path, "rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0 || head.stdout.trim() !== pr.headRefOid) throw new Error(`The owning checkout does not match PR head ${pr.headRefOid}`);
  const status = commandRunner("git", ["-C", worktree.checkout_path, "status", "--porcelain"]);
  if (status.status !== 0 || status.stdout.trim() !== "") throw new Error(`The owning checkout is not clean for ${repository}#${pr.number}`);
  const panes = snapshot.panes.filter((pane) => pane.workspace_id === workspace.workspace_id && directoryMatches(provenance.path, pane.cwd));
  if (panes.length === 0) throw new Error(`The owning Herdr workspace has no pane for ${repository}#${pr.number}`);
  for (const pane of panes) {
    const processInfo = commandRunner(executable, ["pane", "process-info", "--pane", pane.pane_id!]);
    if (processInfo.status !== 0) throw new Error(processInfo.stderr.trim() || `Herdr could not inspect pane ${pane.pane_id}`);
    if (containsFixerCommand(processInfo.stdout, repository, pr)) throw new Error(`A from-pr-review fixer is already active for ${repository}#${pr.number}`);
  }
  const activeAgents = snapshot.agents.filter((agent) => agent.workspace_id === workspace.workspace_id &&
    directoryMatches(provenance.path, agent.cwd) && (agent.launch_pending === true ||
      (agent.agent !== null && agent.agent !== undefined && ["working", "blocked", "unknown"].includes((agent.agent_status ?? "unknown").toLowerCase()))));
  if (activeAgents.length > 0) throw new Error(`An active agent already owns the PR worktree for ${repository}#${pr.number}`);
  const occupiedPaneIds = new Set(snapshot.agents.filter((agent) => agent.workspace_id === workspace.workspace_id &&
    directoryMatches(provenance.path, agent.cwd) && agent.agent !== null && agent.agent !== undefined)
    .map((agent) => agent.pane_id));
  const availablePane = panes.find((pane) => typeof pane.pane_id === "string" && !occupiedPaneIds.has(pane.pane_id));
  if (!availablePane?.pane_id) throw new Error(`No available pane exists in the owning workspace for ${repository}#${pr.number}`);
  return { workspaceId: workspace.workspace_id!, checkoutPath: worktree.checkout_path, paneId: availablePane.pane_id };
}

function fixerPrompt(repository: string, pr: PullRequest, workspaceId: string, headSha: string): string {
  return [
    "I am explicitly asking you to commit and push in this run: commit after each green step, push to the branch, update the PR with gh. Don't ask again.",
    `Commit and push only to the existing PR branch ${pr.headRefName}. PR: ${pr.url}`,
    `Dispatch identity: TRACER_DISPATCH:${repository}#${pr.number}:${headSha}`,
    `Repository: ${repository}`,
    `Herdr workspace ID: ${workspaceId}`,
    `Verified head SHA: ${headSha}`,
    `Current verdict: gate:needs-fix for ${headSha}`,
    `Run from-pr-review ${pr.url} exactly, following its review-thread disposition, verification, commit/push, and thread-reply contract. Never merge, force-push, switch branches, or create another PR. If the PR head, branch, or workspace context does not match, stop without editing.`,
    `@review-gate ${pr.url}`,
  ].join("\n\n");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function notifyDispatchStop(candidate: NotificationCandidate, repository: string, pullRequestNumber: number, pullRequestUrl: string, message: string, environment: NodeJS.ProcessEnv, state: NotificationState, commandRunner: CommandRunner, logger: Logger): void {
  const stopKey = `${candidate.key}:dispatch-stopped`;
  if (state.notified.includes(stopKey) || !pluginIsEnabled(environment, commandRunner)) return;
  state.notified.push(stopKey);
  writeNotificationState(statePath(environment), state);
  try {
    sendNotification({ ...candidate, key: stopKey, title: `Review Gate needs-fix dispatch stopped: ${repository}#${pullRequestNumber}`, body: `${pullRequestUrl}\nStopped without dispatching: ${message}` }, environment, commandRunner);
  } catch (error) {
    logFailure(logger, repository, pullRequestNumber, error);
  }
}

function dispatchFixer(repository: string, pr: PullRequest, target: DispatchTarget, headSha: string, environment: NodeJS.ProcessEnv, commandRunner: CommandRunner): void {
  const executable = environment.HERDR_BIN_PATH ?? "herdr";
  if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
  const split = commandRunner(executable, ["pane", "split", target.paneId, "--direction", "right", "--cwd", target.checkoutPath, "--no-focus"]);
  if (split.status !== 0) throw new Error(split.stderr.trim() || "Herdr could not split the fixer pane");
  const envelope = parseJson<{ result?: { pane?: { pane_id?: string; workspace_id?: string } } }>(split.stdout, "Herdr fixer pane split");
  const pane = envelope.result?.pane;
  if (typeof pane?.pane_id !== "string" || pane.workspace_id !== target.workspaceId) {
    throw new Error("Herdr created a fixer pane outside the owning workspace");
  }
  const label = commandRunner(executable, ["pane", "rename", pane.pane_id, `tracer-review-fix-${pr.number}`]);
  if (label.status !== 0) throw new Error(label.stderr.trim() || "Herdr could not label the fixer pane");
  const prompt = fixerPrompt(repository, pr, target.workspaceId, headSha);
  const command = `crush run --cwd ${shellQuote(target.checkoutPath)} ${shellQuote(prompt)}`;
  const run = commandRunner(executable, ["pane", "run", pane.pane_id, command]);
  if (run.status !== 0) throw new Error(run.stderr.trim() || "Herdr could not start Crush in the fixer pane");
}

function samePullRequestIdentity(left: PullRequest, right: PullRequest): boolean {
  return left.number === right.number && left.state === right.state && left.title === right.title && left.url === right.url &&
    left.baseRefName === right.baseRefName && left.headRefOid === right.headRefOid && left.headRefName === right.headRefName &&
    JSON.stringify(left.labels.map((label) => label.name).sort()) === JSON.stringify(right.labels.map((label) => label.name).sort()) &&
    JSON.stringify(left.closingIssuesReferences.map((issue) => issue.number).sort()) === JSON.stringify(right.closingIssuesReferences.map((issue) => issue.number).sort());
}

function pullRequestIsAuthorizedForDispatch(pr: PullRequest): boolean {
  return pr.state === "OPEN" && !/^\[(?:HITL|needs-human|needs-fix)\]/i.test(pr.title);
}

function issueHitlStop(repository: string, pr: PullRequest, issueNumber: number, issue: IssueMetadata): NotificationCandidate | null {
  if (issue.state !== "OPEN" || !hasNeedsFixVerdictLabel(pr) || !governingIssueHasExplicitHitl(issue)) return null;
  return {
    key: `${repository}#${pr.number}:${pr.headRefOid}:issue-hitl:${issueNumber}`,
    title: `Review Gate stopped for HITL governing issue: ${repository}#${issueNumber}`,
    body: `${pr.url}\nStopped without dispatching: governing issue #${issueNumber} requires human input.\nNext action: gh issue view ${issueNumber} --repo ${repository} --web`,
    verdict: "needs-human",
  };
}

function actionableCandidate(repository: string, initial: PullRequest, config: WatcherConfig, environment: NodeJS.ProcessEnv, commandRunner: CommandRunner, priorAttempt: import("../lib/review-gate-eligibility").AttemptState | null = null): NotificationCandidate | null {
  if (initial.state !== "OPEN" || initial.closingIssuesReferences.length !== 1) return null;
  if (hasHitl(initial.labels)) return { key: `${repository}#${initial.number}:${initial.headRefOid}:hitl`, title: `Review Gate stopped for HITL pull request: ${repository}#${initial.number}`, body: `${initial.url}\nStopped without dispatching: the PR carries a human-in-the-loop label.`, verdict: "needs-human" };
  const issueNumber = initial.closingIssuesReferences[0].number;
  const hasNeedsHumanLabel = initial.labels.some(({ name }) => name === "gate:needs-human");
  const issueStopsCandidate = (issue: IssueMetadata) => issue.state !== "OPEN" ||
    (governingIssueIsHitl(issue) && !(hasNeedsHumanLabel && governingIssueHasExplicitHitl(issue)));
  const issue = issueMetadata(repository, issueNumber, commandRunner);
  if (issueStopsCandidate(issue)) return issueHitlStop(repository, initial, issueNumber, issue);
  const comments = reviewComments(repository, initial.number, commandRunner);
  const decision = pullRequestDecision(repository, initial, comments, config.reviewer_logins, commandRunner, priorAttempt);
  if (hasNeedsHumanLabel && decision.kind !== "notify-only") return null;
  const candidate = notificationCandidate(repository, initial, decision);
  if (!candidate) return null;

  const current = pullRequest(repository, initial.number, commandRunner);
  if (!samePullRequestIdentity(initial, current) || !pullRequestIsAuthorizedForDispatch(current) || hasHitl(current.labels)) return null;
  const currentIssue = issueMetadata(repository, issueNumber, commandRunner);
  if (issueStopsCandidate(currentIssue)) return issueHitlStop(repository, current, issueNumber, currentIssue);
  const currentComments = reviewComments(repository, initial.number, commandRunner);
  const currentDecision = pullRequestDecision(repository, current, currentComments, config.reviewer_logins, commandRunner, priorAttempt);
  const currentCandidate = notificationCandidate(repository, current, currentDecision);
  if (!currentCandidate || currentCandidate.key !== candidate.key || currentCandidate.body !== candidate.body) return null;
  if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
  const finalIssue = issueMetadata(repository, issueNumber, commandRunner);
  if (issueStopsCandidate(finalIssue)) return issueHitlStop(repository, current, issueNumber, finalIssue);
  const finalPr = pullRequest(repository, initial.number, commandRunner);
  if (!samePullRequestIdentity(current, finalPr) || !pullRequestIsAuthorizedForDispatch(finalPr) || hasHitl(finalPr.labels)) return null;
  return currentCandidate;
}

function logFailure(logger: Logger, repository: string, number: number, error: unknown): void {
  logger(`Stopped on ${repository} PR #${number}: ${error instanceof Error ? error.message : String(error)}`);
}

function notifyOnce(candidate: NotificationCandidate, environment: NodeJS.ProcessEnv, state: NotificationState, commandRunner: CommandRunner): void {
  if (state.notified.includes(candidate.key)) return;
  if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
  state.notified.push(candidate.key);
  writeNotificationState(statePath(environment), state);
  try {
    sendNotification(candidate, environment, commandRunner);
  } catch (error) {
    state.notified = state.notified.filter((key) => key !== candidate.key);
    writeNotificationState(statePath(environment), state);
    throw error;
  }
}

function reconcileRepository(repository: string, config: WatcherConfig, environment: NodeJS.ProcessEnv, dependencies: DispatchDependencies, commandRunner: CommandRunner, logger: Logger): void {
  const { state, paused } = dependencies;
  let prs: PullRequest[];
  try {
    prs = pullRequests(repository, commandRunner);
  } catch (error) {
    logger(`Stopped on ${repository}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const openPrefixes = prs.map((pr) => `${repository}#${pr.number}:`);
  state.notified = state.notified.filter((key) => !key.startsWith(`${repository}#`) || openPrefixes.some((prefix) => key.startsWith(prefix)));
  state.dispatched = (state.dispatched ?? []).filter((key) => !key.startsWith(`${repository}#`) || openPrefixes.some((prefix) => key.startsWith(prefix)));
  for (const pr of prs) {
    try {
      const dispatchKey = dispatchIdentity(repository, pr);
      const stoppedCandidate = { key: dispatchKey, title: "", body: "", verdict: "needs-fix" as const };
      let candidate: NotificationCandidate | null;
      try {
        candidate = actionableCandidate(repository, pr, config, environment, commandRunner);
      } catch (error) {
        if (hasNeedsFixVerdictLabel(pr)) {
          notifyDispatchStop(stoppedCandidate, repository, pr.number, pr.url, `Could not verify dispatch eligibility: ${error instanceof Error ? error.message : String(error)}`, environment, state, commandRunner, logger);
        }
        throw error;
      }
      if (!candidate) {
        if (pr.labels.some(({ name }) => name === "gate:blocked")) {
          const key = `${repository}#${pr.number}:${pr.headRefOid}:blocked`;
          notifyOnce({ key, title: `Review Gate is blocked: ${repository}#${pr.number}`, body: `${pr.url}\nNext action: gh pr checks ${pr.number}`, verdict: "needs-human" }, environment, state, commandRunner);
        }
        if (hasNeedsFixVerdictLabel(pr) && !hasHitl(pr.labels) && pr.closingIssuesReferences.length === 1) {
          try {
            const issue = issueMetadata(repository, pr.closingIssuesReferences[0].number, commandRunner);
            if (issue.state === "OPEN" && !governingIssueIsHitl(issue)) {
              notifyDispatchStop(stoppedCandidate, repository, pr.number, pr.url, "The current verdict or authorization state is stale, malformed, mismatched, or ineligible.", environment, state, commandRunner, logger);
            }
          } catch (error) {
            logFailure(logger, repository, pr.number, error);
          }
        }
        continue;
      }
      if (candidate.verdict === "needs-human") {
        notifyOnce(candidate, environment, state, commandRunner);
        continue;
      }
      if ((state.dispatched ?? []).includes(candidate.key)) continue;
      if (paused.has(candidate.key)) {
        notifyDispatchStop(candidate, repository, pr.number, pr.url, "An active fixer already owns this PR/head.", environment, state, commandRunner, logger);
        continue;
      }
      try {
        if (!nativeBlockersClosed(repository, pr.closingIssuesReferences[0].number, commandRunner)) {
          throw new Error(`Governing issue #${pr.closingIssuesReferences[0].number} has an open native blocker`);
        }
        requiredChecksPassed(repository, pr, commandRunner);
        const target = dispatchTarget(repository, pr, dependencies.snapshot, environment, commandRunner);
        const current = pullRequest(repository, pr.number, commandRunner);
        const issueNumber = pr.closingIssuesReferences[0].number;
        const currentIssue = issueMetadata(repository, issueNumber, commandRunner);
        const currentIssueStop = samePullRequestIdentity(pr, current) ? issueHitlStop(repository, current, issueNumber, currentIssue) : null;
        if (currentIssueStop) {
          notifyOnce(currentIssueStop, environment, state, commandRunner);
          continue;
        }
        if (!samePullRequestIdentity(pr, current) || !pullRequestIsAuthorizedForDispatch(current) || currentIssue.state !== "OPEN" ||
          !nativeBlockersClosed(repository, pr.closingIssuesReferences[0].number, commandRunner) ||
          governingIssueIsHitl(currentIssue) || hasHitl(current.labels) || !pluginIsEnabled(environment, commandRunner)) {
          throw new Error("PR, governing issue, blocker, or plugin state changed before dispatch");
        }
        const latestComments = reviewComments(repository, pr.number, commandRunner);
        const latestDecision = pullRequestDecision(repository, current, latestComments, config.reviewer_logins, commandRunner);
        if (latestDecision.kind !== "dispatch") throw new Error("The current trusted verdict is no longer eligible for dispatch");
        requiredChecksPassed(repository, current, commandRunner);
        if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
        const currentHerdrState = commandRunner(environment.HERDR_BIN_PATH ?? "herdr", ["api", "snapshot"]);
        if (currentHerdrState.status !== 0) throw new Error(currentHerdrState.stderr.trim() || "Herdr session became unavailable before dispatch");
        const currentSnapshot = parseSnapshot(currentHerdrState.stdout);
        const latestTarget = dispatchTarget(repository, current, currentSnapshot, environment, commandRunner);
        if (latestTarget.workspaceId !== target.workspaceId || latestTarget.checkoutPath !== target.checkoutPath) {
          throw new Error("The owning Herdr workspace changed before dispatch");
        }
        const finalPr = pullRequest(repository, pr.number, commandRunner);
        const finalIssue = issueMetadata(repository, issueNumber, commandRunner);
        const finalIssueStop = samePullRequestIdentity(current, finalPr) ? issueHitlStop(repository, finalPr, issueNumber, finalIssue) : null;
        if (finalIssueStop) {
          notifyOnce(finalIssueStop, environment, state, commandRunner);
          continue;
        }
        if (!samePullRequestIdentity(current, finalPr) || !pullRequestIsAuthorizedForDispatch(finalPr) || finalIssue.state !== "OPEN" || governingIssueIsHitl(finalIssue) ||
          hasHitl(finalPr.labels) || !nativeBlockersClosed(repository, pr.closingIssuesReferences[0].number, commandRunner) ||
          !pluginIsEnabled(environment, commandRunner)) {
          throw new Error("PR, governing issue, blocker, or plugin state changed immediately before dispatch");
        }
        const finalDecision = pullRequestDecision(repository, finalPr, reviewComments(repository, pr.number, commandRunner), config.reviewer_logins, commandRunner);
        if (finalDecision.kind !== "dispatch") throw new Error("The current trusted verdict is no longer eligible for dispatch");
        requiredChecksPassed(repository, finalPr, commandRunner);
        if ((state.dispatched ?? []).includes(candidate.key)) continue;
        if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
        state.dispatched = [...(state.dispatched ?? []), candidate.key];
        writeNotificationState(statePath(environment), state);
        dispatchFixer(repository, finalPr, latestTarget, finalDecision.verdict.headSha, environment, commandRunner);
        sendNotification({ ...candidate, body: `${current.url}\nDispatch started in Herdr workspace ${latestTarget.workspaceId} for head ${latestDecision.verdict.headSha}.` }, environment, commandRunner);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/already active|active agent|already occupies|fixer pane/i.test(message)) paused.add(candidate.key);
        notifyDispatchStop(candidate, repository, pr.number, pr.url, message, environment, state, commandRunner, logger);
        logFailure(logger, repository, pr.number, error);
      }
    } catch (error) {
      logFailure(logger, repository, pr.number, error);
    }
  }
}

function githubRepositoryFromRemote(remote: string): string | null {
  const match = remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return match?.[1].toLowerCase() ?? null;
}

function watchedRepositories(snapshot: HerdrSnapshot, config: WatcherConfig, commandRunner: CommandRunner): { repository: string; repositoryRoots: string[] }[] {
  return config.repositories.flatMap((repository) => {
    const expectedRepoName = repository.split("/").at(-1)?.toLowerCase();
    const repositoryRoots = snapshot.workspaces.flatMap((workspace) => {
      const worktree = workspace.worktree;
      if (!worktree || typeof worktree.repo_root !== "string" || typeof worktree.repo_name !== "string" ||
        worktree.repo_name.toLowerCase() !== expectedRepoName) return [];
      const result = commandRunner("git", ["-C", worktree.repo_root, "remote", "get-url", "origin"]);
      if (result.status !== 0 || githubRepositoryFromRemote(result.stdout.trim()) !== repository.toLowerCase()) return [];
      return [worktree.repo_root];
    });
    const uniqueRoots = [...new Set(repositoryRoots)];
    if (uniqueRoots.length > 1) throw new Error(`Ambiguous Herdr repositories for watched repository ${repository}`);
    return uniqueRoots.length ? [{ repository, repositoryRoots: uniqueRoots }] : [];
  });
}

function parseSnapshot(output: string): HerdrSnapshot {
  const response = parseJson<{ result?: { type?: string; snapshot?: HerdrSnapshot } }>(output, "Herdr session snapshot");
  const snapshot = response.result?.snapshot;
  if (response.result?.type !== "session_snapshot" || !snapshot || snapshot.protocol !== HERDR_PROTOCOL ||
    !Array.isArray(snapshot.workspaces) || !Array.isArray(snapshot.panes) || !Array.isArray(snapshot.agents)) {
    throw new Error("Herdr returned an unsupported or incomplete session snapshot");
  }
  return snapshot;
}

async function readHerdrSnapshot(environment: NodeJS.ProcessEnv, commandRunner: CommandRunner): Promise<HerdrSnapshot> {
  const result = commandRunner(environment.HERDR_BIN_PATH ?? "herdr", ["api", "snapshot"]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || "Herdr session is unavailable");
  return parseSnapshot(result.stdout);
}

async function reconcile(environment: NodeJS.ProcessEnv, dependencies: WatcherDependencies = {}): Promise<void> {
  const config = configuredRepositories(environment);
  if (!config.reviewer_logins.length) throw new Error("Reviewer allowlist is empty");
  if (environment.HERDR_ENV !== "1") throw new Error("Watcher must run from an active Herdr plugin context");
  const commandRunner = dependencies.commandRunner ?? runCommand;
  const logger = dependencies.logger ?? console.error;
  const snapshot = await (dependencies.snapshot ?? (() => readHerdrSnapshot(environment, commandRunner)))();
  if (snapshot.protocol !== HERDR_PROTOCOL || !Array.isArray(snapshot.workspaces) || !Array.isArray(snapshot.panes) || !Array.isArray(snapshot.agents)) {
    throw new Error("Herdr snapshot is unsupported or incomplete");
  }
  if (!pluginIsEnabled(environment, commandRunner)) throw new Error("Herdr watcher plugin is disabled or unavailable");
  const path = statePath(environment);
  const result = await withStateLock(path, () => {
    const state = readNotificationState(path);
    const watched = watchedRepositories(snapshot, config, commandRunner);
    const dispatchDependencies: DispatchDependencies = { snapshot, state, paused: new Set<string>() };
    for (const entry of watched) reconcileRepository(entry.repository, config, environment, dispatchDependencies, commandRunner, logger);
    writeNotificationState(path, state);
  });
  if (result === null) logger("Skipped reconciliation because another watcher owns the state lock");
}

async function waitForHerdrEvent(socketPath: string, timeoutMs: number): Promise<HerdrEvent | null> {
  return await new Promise((accept, reject) => {
    let buffer = "";
    let connection: Awaited<ReturnType<typeof Bun.connect>> | null = null;
    let subscribed = false;
    let settled = false;
    const finish = (error?: Error, event: HerdrEvent | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection?.end();
      if (error) reject(error);
      else accept(event);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    Bun.connect({
      unix: socketPath,
      socket: {
        data(_socket, data) {
          buffer += new TextDecoder().decode(data);
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const value = parseJson<{ id?: string; event?: string; data?: { type?: string }; error?: { code?: string; message?: string } }>(line, "Herdr event stream");
            if (value.id === "tracer-watcher:subscribe") {
              if (value.error) finish(new Error(`Herdr subscription failed: ${value.error.message ?? value.error.code ?? "unknown error"}`));
              else subscribed = true;
              continue;
            }
            if (!subscribed) continue;
            if (value.error?.code === "events_lost") finish();
            else finish(undefined, { event: value.event, data: value.data });
            return;
          }
        },
        open(socket) {
          socket.write(`${JSON.stringify({
            id: "tracer-watcher:subscribe",
            method: "events.subscribe",
            params: { subscriptions: ["workspace.created", "workspace.closed", "worktree.created", "worktree.opened", "worktree.removed"].map((type) => ({ type })) },
          })}\n`);
        },
        error(_socket, error) {
          finish(new Error(`Herdr event stream failed: ${error.message}`));
        },
        close() {
          finish();
        },
      },
    }).then((socket) => { connection = socket; }).catch((error) => finish(new Error(`Herdr event stream failed: ${String(error)}`)));
  });
}

async function watch(environment: NodeJS.ProcessEnv, dependencies: WatcherDependencies = {}): Promise<void> {
  const config = configuredRepositories(environment);
  if (environment.HERDR_ENV !== "1") throw new Error("Watcher must run from an active Herdr plugin context");
  const commandRunner = dependencies.commandRunner ?? runCommand;
  const logger = dependencies.logger ?? console.error;
  const pause = dependencies.pause ?? ((milliseconds) => new Promise((accept) => setTimeout(accept, milliseconds)));
  const enabled = dependencies.pluginEnabled ?? (() => pluginIsEnabled(environment, commandRunner));
  const wait = dependencies.waitForEvent ?? ((timeoutMs) => waitForHerdrEvent(environment.HERDR_SOCKET_PATH as string, timeoutMs));
  const interval = config.refresh_interval_seconds * 1000;
  while (environment.HERDR_ENV === "1" && enabled()) {
    try {
      await reconcile(environment, { ...dependencies, commandRunner, logger });
      if (environment.HERDR_ENV !== "1" || !enabled()) return;
      await wait(interval);
    } catch (error) {
      logger(`Herdr watcher reconnecting after error: ${error instanceof Error ? error.message : String(error)}`);
      if (environment.HERDR_ENV !== "1" || !enabled()) return;
      try {
        await readHerdrSnapshot(environment, commandRunner);
      } catch {
        logger("Herdr session is unavailable; restart Herdr, then verify the watcher plugin is enabled with `herdr plugin list`.");
        return;
      }
      await pause(Math.min(interval, 10_000));
    }
  }
}

async function runWatcher(argv: string[], environment: NodeJS.ProcessEnv, dependencies: WatcherDependencies = {}): Promise<void> {
  if (argv.includes("--check")) {
    configuredRepositories(environment);
    return;
  }
  if (argv.includes("--once")) {
    await reconcile(environment, dependencies);
    return;
  }
  await watch(environment, dependencies);
}

if (import.meta.main) {
  runWatcher(process.argv.slice(2), process.env).catch((error) => {
    console.error(`Tracer Herdr watcher stopped: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

export {
  actionableCandidate,
  dispatchTarget,
  configuredRepositories,
  correctiveReviewHistory,
  governingIssueIsHitl,
  hasHitl,
  loadConfig,
  notificationCandidate,
  parseSnapshot,
  parseToml,
  pluginIsEnabled,
  pullRequestDecision,
  readHerdrSnapshot,
  readNotificationState,
  reconcile,
  watchedRepositories,
  runWatcher,
  validateConfig,
  watch,
  writeNotificationState,
  type CommandResult,
  type CommandRunner,
  type NotificationCandidate,
  type NotificationState,
  type WatcherConfig,
  type WatcherDependencies,
};
