#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type GitResult = {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  args: string[];
};

export class GitCommandError extends Error {
  constructor(
    readonly args: string[],
    readonly status: number | null,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    const detail = stderr.trim() || stdout.trim() || (status === null ? "git could not be started" : `exit status ${status}`);
    super(`git ${args.join(" ")} failed: ${detail}`);
    this.name = "GitCommandError";
  }
}

// Git is always invoked with an argument vector and no shell, so repository
// paths, branch names, and issue data are never interpreted as shell text.
export function git(repoPath: string, args: string[]): GitResult {
  const result = spawnSync("git", args, {
    cwd: repoPath,
    encoding: "utf8",
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });

  const stderr = result.stderr ?? "";
  const stdout = result.stdout ?? "";
  if (result.error) {
    return { ok: false, status: result.status, stdout, stderr: `${stderr}${result.error.message}`, args };
  }
  return { ok: result.status === 0, status: result.status, stdout, stderr, args };
}

function gitOrThrowRaw(repoPath: string, args: string[]): string {
  const result = git(repoPath, args);
  if (!result.ok) throw new GitCommandError(result.args, result.status, result.stderr, result.stdout);
  return result.stdout;
}

function gitOrThrow(repoPath: string, args: string[]): string {
  return gitOrThrowRaw(repoPath, args).trim();
}

function validatePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function validateRevision(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0") || value.startsWith("-")) {
    throw new Error(`${label} must be a non-empty revision that does not start with '-'`);
  }
}

export function slugifyIssueTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

export function issueBranchFor(issueNumber: number, title?: string): string {
  validatePositiveInteger(issueNumber, "issueNumber");
  const slug = title ? slugifyIssueTitle(title) : "";
  return slug ? `${issueNumber}-${slug}` : `issue-${issueNumber}`;
}

function validateIssueBranchName(repoPath: string, branch: string): void {
  if (typeof branch !== "string" || branch.trim() === "") {
    throw new Error("issue branch name must be non-empty");
  }
  if (branch === "HEAD" || branch.startsWith("-")) {
    throw new Error(`invalid issue branch name: ${branch}`);
  }
  const result = git(repoPath, ["check-ref-format", "--branch", branch]);
  if (!result.ok) {
    throw new Error(`invalid issue branch name: ${branch}`);
  }
}

export function parseSymrefHead(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^ref:\s+refs\/heads\/(\S+)\tHEAD$/);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function resolveDefaultBranch(repoPath: string, remote = "origin"): string {
  const live = git(repoPath, ["ls-remote", "--symref", remote, "HEAD"]);
  if (live.ok) {
    const branch = parseSymrefHead(live.stdout);
    if (branch) return branch;
  }

  const symbolic = git(repoPath, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  if (symbolic.ok) {
    const prefix = `refs/remotes/${remote}/`;
    const ref = symbolic.stdout.trim();
    if (ref.startsWith(prefix) && ref.length > prefix.length) {
      return ref.slice(prefix.length);
    }
  }

  const detail = (live.stderr || symbolic.stderr || "").trim() || "remote HEAD is not a symbolic branch ref";
  throw new Error(`unable to resolve the default branch for remote '${remote}': ${detail}`);
}

export type RemoteBase = {
  remote: string;
  defaultBranch: string;
  baseRef: string;
  baseCommit: string;
};

export function fetchAndResolveBase(repoPath: string, options: { remote?: string } = {}): RemoteBase {
  const remote = options.remote ?? "origin";
  if (!/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith("-")) {
    throw new Error(`invalid remote name: ${remote}`);
  }

  gitOrThrow(repoPath, ["fetch", "--prune", remote]);
  const defaultBranch = resolveDefaultBranch(repoPath, remote);
  validateIssueBranchName(repoPath, defaultBranch);
  const baseRef = `refs/remotes/${remote}/${defaultBranch}`;
  gitOrThrow(repoPath, ["fetch", remote, `+refs/heads/${defaultBranch}:${baseRef}`]);
  const baseCommit = gitOrThrow(repoPath, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  if (!/^[0-9a-f]{40}$/.test(baseCommit)) {
    throw new Error(`resolved base for ${baseRef} is not a 40-character commit SHA`);
  }
  const advertised = git(repoPath, ["ls-remote", "--exit-code", remote, `refs/heads/${defaultBranch}`]);
  if (!advertised.ok) {
    throw new GitCommandError(advertised.args, advertised.status, advertised.stderr, advertised.stdout);
  }
  const advertisedCommit = advertised.stdout.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (advertisedCommit !== baseCommit) {
    throw new Error(`fetched base for ${baseRef} does not match the current remote tip ${advertisedCommit || "unknown"}`);
  }
  return { remote, defaultBranch, baseRef, baseCommit };
}

export type StatusEntry = {
  status: string;
  path: string;
  originalPath?: string;
};

export type WorkingTreeState = {
  currentBranch: string | null;
  headSha: string;
  entries: StatusEntry[];
  trackedChanges: StatusEntry[];
  untracked: StatusEntry[];
};

export function parsePorcelainStatus(output: string): StatusEntry[] {
  const records = output.split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    const path = record.slice(3);
    let originalPath: string | undefined;
    if (status.includes("R") || status.includes("C")) {
      originalPath = records[index + 1];
      index += 1;
    }
    entries.push(originalPath === undefined ? { status, path } : { status, path, originalPath });
  }
  return entries;
}

export function inspectWorkingTree(repoPath: string): WorkingTreeState {
  const branch = git(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branch.ok ? branch.stdout.trim() : null;
  const headSha = gitOrThrow(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const statusResult = git(repoPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusResult.ok) {
    throw new GitCommandError(statusResult.args, statusResult.status, statusResult.stderr, statusResult.stdout);
  }
  const entries = parsePorcelainStatus(statusResult.stdout);
  const trackedChanges = entries.filter((entry) => entry.status !== "??" && entry.status !== "!!");
  const untracked = entries.filter((entry) => entry.status === "??");
  return { currentBranch, headSha, entries, trackedChanges, untracked };
}

function refExists(repoPath: string, ref: string): boolean {
  return git(repoPath, ["show-ref", "--verify", "--quiet", ref]).ok;
}

export type ExistingPullRequest = {
  number: number;
  headRefName: string;
  headSha: string;
};

export type GhRunner = (command: string, args: string[]) => string;

export function detectExistingPullRequest(
  branch: string,
  options: { repo?: string; run?: GhRunner } = {},
): ExistingPullRequest | null {
  const args = ["pr", "list", "--state", "open", "--head", branch, "--json", "number,headRefName,headRefOid"];
  if (options.repo) args.push("--repo", options.repo);
  const output = options.run
    ? options.run("gh", args)
    : spawnSync("gh", args, { encoding: "utf8", shell: false, stdio: ["ignore", "pipe", "pipe"] }).stdout ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("gh pr list returned invalid JSON while detecting an existing pull request");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("gh pr list returned a non-array payload while detecting an existing pull request");
  }
  if (parsed.length === 0) return null;
  if (parsed.length > 1) {
    throw new Error(`multiple open pull requests match issue branch '${branch}'`);
  }
  const item = parsed[0] as Record<string, unknown>;
  if (
    !Number.isSafeInteger(item.number)
    || Number(item.number) <= 0
    || item.headRefName !== branch
    || typeof item.headRefOid !== "string"
    || !/^[0-9a-f]{40}$/i.test(item.headRefOid)
  ) {
    throw new Error(`gh pr list returned an invalid pull request for issue branch '${branch}'`);
  }
  return { number: Number(item.number), headRefName: item.headRefName, headSha: String(item.headRefOid).toLowerCase() };
}

export type PreflightOptions = {
  issueNumber: number;
  branch?: string;
  title?: string;
  remote?: string;
  findExistingPullRequest?: (branch: string) => ExistingPullRequest | null;
};

export type PreflightResult = {
  repoPath: string;
  issueNumber: number;
  remote: string;
  defaultBranch: string;
  baseRef: string;
  baseCommit: string;
  issueBranch: string;
  currentBranch: string | null;
  headSha: string;
  trackedChanges: StatusEntry[];
  untracked: StatusEntry[];
  localIssueBranchExists: boolean;
  remoteIssueBranchExists: boolean;
  existingPullRequest: ExistingPullRequest | null;
};

export function preflightRepository(repoPath: string, options: PreflightOptions): PreflightResult {
  validatePositiveInteger(options.issueNumber, "issueNumber");
  const issueBranch = options.branch ?? issueBranchFor(options.issueNumber, options.title);
  validateIssueBranchName(repoPath, issueBranch);

  const base = fetchAndResolveBase(repoPath, { remote: options.remote });
  const tree = inspectWorkingTree(repoPath);
  const existingPullRequest = options.findExistingPullRequest ? options.findExistingPullRequest(issueBranch) : null;

  return {
    repoPath,
    issueNumber: options.issueNumber,
    remote: base.remote,
    defaultBranch: base.defaultBranch,
    baseRef: base.baseRef,
    baseCommit: base.baseCommit,
    issueBranch,
    currentBranch: tree.currentBranch,
    headSha: tree.headSha,
    trackedChanges: tree.trackedChanges,
    untracked: tree.untracked,
    localIssueBranchExists: refExists(repoPath, `refs/heads/${issueBranch}`),
    remoteIssueBranchExists: refExists(repoPath, `refs/remotes/${base.remote}/${issueBranch}`),
    existingPullRequest,
  };
}

export type EnsureIssueBranchOptions = PreflightOptions & {
  allowTrackedChanges?: boolean;
};

export type EnsureIssueBranchStop =
  | "dirty-tracked-unrelated"
  | "detached-head"
  | "unexpected-branch"
  | "issue-branch-is-default";

export type EnsureIssueBranchResult =
  | {
      ok: true;
      action: "created" | "resumed";
      branch: string;
      baseCommit: string;
      defaultBranch: string;
      defaultBranchRef: string | null;
      headSha: string;
      preflight: PreflightResult;
      detail: string;
    }
  | {
      ok: false;
      outcome: EnsureIssueBranchStop;
      detail: string;
      nextAction: string;
      preflight: PreflightResult;
    };

function describeStatusEntries(entries: StatusEntry[]): string {
  return entries
    .map((entry) => `${entry.path}${entry.originalPath ? ` (from ${entry.originalPath})` : ""}`)
    .join(", ");
}

function existingDefaultBranchRef(repoPath: string, defaultBranch: string): string | null {
  const ref = `refs/heads/${defaultBranch}`;
  if (!refExists(repoPath, ref)) return null;
  return gitOrThrow(repoPath, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

export function ensureIssueBranch(repoPath: string, options: EnsureIssueBranchOptions): EnsureIssueBranchResult {
  const preflight = preflightRepository(repoPath, options);
  const { issueBranch, currentBranch, defaultBranch, trackedChanges, localIssueBranchExists, remoteIssueBranchExists } = preflight;

  if (issueBranch === defaultBranch) {
    return {
      ok: false,
      outcome: "issue-branch-is-default",
      detail: `issue branch '${issueBranch}' is the default branch`,
      nextAction: "use a dedicated issue branch name distinct from the default branch",
      preflight,
    };
  }

  if (trackedChanges.length > 0) {
    if (options.allowTrackedChanges === true && currentBranch === issueBranch) {
      return {
        ok: true,
        action: "resumed",
        branch: issueBranch,
        baseCommit: preflight.baseCommit,
        defaultBranch,
        defaultBranchRef: existingDefaultBranchRef(repoPath, defaultBranch),
        headSha: preflight.headSha,
        preflight,
        detail: `resumed authorized continuation on ${issueBranch} with tracked changes preserved`,
      };
    }

    if (options.allowTrackedChanges !== true) {
      return {
        ok: false,
        outcome: "dirty-tracked-unrelated",
        detail: `tracked changes present (${describeStatusEntries(trackedChanges)}); explicit authorization to continue with tracked changes is required`,
        nextAction: "commit or resolve the tracked changes on the issue branch, or move them to a dedicated worktree; no reset, stash, or clean was performed",
        preflight,
      };
    }

    return {
      ok: false,
      outcome: "dirty-tracked-unrelated",
      detail: `tracked changes on '${currentBranch ?? "detached HEAD"}' are not an authorized continuation of issue branch '${issueBranch}' (${describeStatusEntries(trackedChanges)})`,
      nextAction: `switch to '${issueBranch}' or preserve the changes in a dedicated worktree before resuming; no reset, stash, or clean was performed`,
      preflight,
    };
  }

  if (currentBranch === issueBranch) {
    return {
      ok: true,
      action: "resumed",
      branch: issueBranch,
      baseCommit: preflight.baseCommit,
      defaultBranch,
      defaultBranchRef: existingDefaultBranchRef(repoPath, defaultBranch),
      headSha: preflight.headSha,
      preflight,
      detail: `resumed existing issue branch ${issueBranch}`,
    };
  }

  if (currentBranch === null) {
    return {
      ok: false,
      outcome: "detached-head",
      detail: "checkout is on a detached HEAD; refusing to create or switch branches automatically",
      nextAction: `check out '${issueBranch}' or the default branch explicitly before resuming`,
      preflight,
    };
  }

  if (currentBranch !== defaultBranch) {
    return {
      ok: false,
      outcome: "unexpected-branch",
      detail: `current branch '${currentBranch}' is neither the default branch '${defaultBranch}' nor the issue branch '${issueBranch}'`,
      nextAction: `switch to '${issueBranch}' for this issue or use a dedicated worktree; no branch was changed`,
      preflight,
    };
  }

  if (localIssueBranchExists) {
    gitOrThrow(repoPath, ["checkout", issueBranch]);
  } else if (remoteIssueBranchExists) {
    gitOrThrow(repoPath, ["checkout", "-b", issueBranch, "--track", `${preflight.remote}/${issueBranch}`]);
  } else {
    gitOrThrow(repoPath, ["checkout", "-b", issueBranch, preflight.baseCommit]);
  }

  const after = inspectWorkingTree(repoPath);
  if (after.currentBranch !== issueBranch) {
    throw new Error(`expected checkout to be on ${issueBranch} after branch transition, found ${after.currentBranch ?? "detached HEAD"}`);
  }

  return {
    ok: true,
    action: localIssueBranchExists || remoteIssueBranchExists ? "resumed" : "created",
    branch: issueBranch,
    baseCommit: preflight.baseCommit,
    defaultBranch,
    defaultBranchRef: existingDefaultBranchRef(repoPath, defaultBranch),
    headSha: after.headSha,
    preflight,
    detail: localIssueBranchExists || remoteIssueBranchExists
      ? `resumed existing issue branch ${issueBranch}`
      : `created ${issueBranch} from ${preflight.baseRef} at ${preflight.baseCommit}`,
  };
}

export type CommitGuardResult =
  | { ok: true; branch: string; headSha: string }
  | { ok: false; reason: "detached-head" | "default-branch" | "wrong-branch"; detail: string };

export function assertCommitTargetAllowed(
  repoPath: string,
  options: { defaultBranch: string; issueBranch: string },
): CommitGuardResult {
  const branch = git(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branch.ok ? branch.stdout.trim() : null;
  const headSha = gitOrThrow(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]);

  if (currentBranch === null) {
    return { ok: false, reason: "detached-head", detail: "refusing to commit on a detached HEAD" };
  }
  if (currentBranch === options.defaultBranch) {
    return {
      ok: false,
      reason: "default-branch",
      detail: `refusing to commit directly on the default branch '${options.defaultBranch}'; create or resume '${options.issueBranch}' first`,
    };
  }
  if (currentBranch !== options.issueBranch) {
    return {
      ok: false,
      reason: "wrong-branch",
      detail: `refusing to commit on '${currentBranch}'; expected issue branch '${options.issueBranch}'`,
    };
  }
  return { ok: true, branch: currentBranch, headSha };
}

function validateExplicitPath(repoPath: string, path: string): string {
  if (typeof path !== "string" || path.trim() === "" || path.includes("\0")) {
    throw new Error("explicit commit path must be a non-empty file path");
  }
  if (path === "." || path.startsWith(":") || isAbsolute(path) || path.endsWith("/")) {
    throw new Error(`explicit commit path must be a single relative file path: ${path}`);
  }
  const absolute = resolve(repoPath, path);
  const rel = relative(resolve(repoPath), absolute);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`explicit commit path escapes the repository: ${path}`);
  }
  if (rel === ".git" || rel.startsWith(`.git/`)) {
    throw new Error(`explicit commit path must not target .git: ${path}`);
  }
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    throw new Error(`explicit commit path does not exist: ${path}`);
  }
  if (stat.isDirectory()) {
    throw new Error(`explicit commit paths must name files, not directories: ${path}`);
  }
  return rel;
}

export type CommitExplicitPathsOptions = {
  paths: string[];
  message: string;
  defaultBranch: string;
  issueBranch: string;
};

export function commitExplicitPaths(repoPath: string, options: CommitExplicitPathsOptions): string {
  const guard = assertCommitTargetAllowed(repoPath, options);
  if (!guard.ok) throw new Error(guard.detail);
  if (options.paths.length === 0) throw new Error("at least one explicit path is required");
  if (options.message.trim() === "") throw new Error("commit message must be non-empty");
  const normalizedPaths = options.paths.map((path) => validateExplicitPath(repoPath, path));

  gitOrThrow(repoPath, ["--literal-pathspecs", "add", "--", ...normalizedPaths]);
  gitOrThrow(repoPath, ["--literal-pathspecs", "commit", "-m", options.message, "--", ...normalizedPaths]);
  const commitSha = gitOrThrow(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const committedPaths = gitOrThrowRaw(repoPath, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", commitSha])
    .split("\0")
    .filter(Boolean);
  const expectedPaths = new Set(normalizedPaths);
  const unexpectedPaths = committedPaths.filter((path) => !expectedPaths.has(path));
  if (unexpectedPaths.length > 0) {
    throw new Error(`commit ${commitSha} included unexpected paths: ${unexpectedPaths.join(", ")}`);
  }
  return commitSha;
}

export type ChangedFile = {
  status: string;
  path: string;
  originalPath?: string;
};

export function parseNameStatusZ(output: string): ChangedFile[] {
  const fields = output.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const originalPath = fields[index + 1];
      const path = fields[index + 2];
      index += 2;
      if (originalPath === undefined || path === undefined) break;
      files.push({ status, path, originalPath });
    } else {
      const path = fields[index + 1];
      index += 1;
      if (path === undefined) break;
      files.push({ status, path });
    }
  }
  return files;
}

export function collectFinalDiffFiles(repoPath: string, baseRef: string, headRef = "HEAD"): ChangedFile[] {
  validateRevision(baseRef, "baseRef");
  validateRevision(headRef, "headRef");
  const output = gitOrThrowRaw(repoPath, [
    "diff",
    "--no-ext-diff",
    "--name-status",
    "-z",
    "--find-renames",
    `${baseRef}...${headRef}`,
  ]);
  return parseNameStatusZ(output);
}

export function formatChangedFile(file: ChangedFile): string {
  return file.originalPath === undefined
    ? `${file.status} ${file.path}`
    : `${file.status} ${file.originalPath} -> ${file.path}`;
}

export function formatChangedFilesLine(files: ChangedFile[]): string {
  const rendered = files.length === 0 ? "none" : files.map(formatChangedFile).join(", ");
  return `- Changed files (final diff): ${rendered}`;
}

export type EvidenceBundleOptions = {
  issueNumber: number;
  baseRef: string;
  defaultBranch: string;
  headRef?: string;
};

export type EvidenceBundle = {
  issueNumber: number;
  closingReference: string;
  headRef: string;
  headSha: string;
  defaultBranch: string;
  baseRef: string;
  baseCommit: string;
  mergeBase: string;
  changedFiles: ChangedFile[];
  changedFilesLine: string;
  workingTreeClean: boolean;
  trackedChanges: StatusEntry[];
  untracked: StatusEntry[];
};

export function generateEvidenceBundle(repoPath: string, options: EvidenceBundleOptions): EvidenceBundle {
  validatePositiveInteger(options.issueNumber, "issueNumber");
  validateRevision(options.baseRef, "baseRef");
  const headRef = options.headRef ?? "HEAD";
  validateRevision(headRef, "headRef");
  if (typeof options.defaultBranch !== "string" || options.defaultBranch.trim() === "") {
    throw new Error("defaultBranch must be non-empty");
  }

  const headSha = gitOrThrow(repoPath, ["rev-parse", "--verify", `${headRef}^{commit}`]);
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error("final head SHA is not a 40-character commit SHA");
  }
  const baseCommit = gitOrThrow(repoPath, ["rev-parse", "--verify", `${options.baseRef}^{commit}`]);
  const mergeBase = gitOrThrow(repoPath, ["merge-base", options.baseRef, headSha]);
  const changedFiles = collectFinalDiffFiles(repoPath, options.baseRef, headRef);
  const tree = inspectWorkingTree(repoPath);

  return {
    issueNumber: options.issueNumber,
    closingReference: `Closes #${options.issueNumber}`,
    headRef,
    headSha,
    defaultBranch: options.defaultBranch,
    baseRef: options.baseRef,
    baseCommit,
    mergeBase,
    changedFiles,
    changedFilesLine: formatChangedFilesLine(changedFiles),
    workingTreeClean: tree.trackedChanges.length === 0,
    trackedChanges: tree.trackedChanges,
    untracked: tree.untracked,
  };
}

export function isEvidenceBundleCurrent(bundle: EvidenceBundle, repoPath: string): boolean {
  try {
    const current = generateEvidenceBundle(repoPath, {
      issueNumber: bundle.issueNumber,
      baseRef: bundle.baseRef,
      defaultBranch: bundle.defaultBranch,
      headRef: bundle.headRef,
    });
    return current.workingTreeClean
      && current.headSha === bundle.headSha
      && current.changedFilesLine === bundle.changedFilesLine;
  } catch {
    return false;
  }
}

export type EvidenceDetails = {
  headSha: string;
  briefWrittenAgainst: string;
  testNodeIds: string;
  verification: string;
  beforeAfter: string;
  realResponse?: string;
  newTestFilesInCi?: string;
  additionalLines?: string[];
};

function validateEvidenceDetailsForHead(bundle: EvidenceBundle, details: EvidenceDetails): void {
  if (typeof details.headSha !== "string" || !/^[0-9a-f]{40}$/.test(details.headSha.toLowerCase())) {
    throw new Error("evidence details must carry the 40-character head SHA they were verified against");
  }
  if (details.headSha.toLowerCase() !== bundle.headSha.toLowerCase()) {
    throw new Error(`stale evidence details for head ${details.headSha}: collect fresh verification and test node IDs for settled head ${bundle.headSha}`);
  }
  if (typeof details.testNodeIds !== "string" || details.testNodeIds.trim() === "") {
    throw new Error(`fresh test node IDs are required for head ${bundle.headSha}`);
  }
  if (typeof details.verification !== "string" || details.verification.trim() === "") {
    throw new Error(`fresh verification evidence is required for head ${bundle.headSha}`);
  }
}

export function renderEvidenceSection(bundle: EvidenceBundle, details: EvidenceDetails): string {
  validateEvidenceDetailsForHead(bundle, details);
  const lines = [
    "## Evidence",
    "",
    `- Head SHA: ${bundle.headSha}`,
    `- Brief written against: ${details.briefWrittenAgainst}`,
    bundle.changedFilesLine,
    ...(details.additionalLines ?? []),
    `- Test node IDs exercising changed paths: ${details.testNodeIds}`,
    `- Verification: ${details.verification}`,
    `- Before / after: ${details.beforeAfter}`,
  ];
  if (details.realResponse !== undefined) lines.push(`- Real response: ${details.realResponse}`);
  if (details.newTestFilesInCi !== undefined) lines.push(`- New test files in CI: ${details.newTestFilesInCi}`);
  return lines.join("\n");
}

export function replaceEvidenceSection(body: string, evidenceSection: string): string {
  const match = /^## Evidence\s*$/m.exec(body);
  const trimmedSection = evidenceSection.trimEnd();
  if (!match) {
    const mergeDanger = /^## Merge Danger\s*$/m.exec(body);
    if (mergeDanger) {
      return `${body.slice(0, mergeDanger.index).trimEnd()}\n\n${trimmedSection}\n\n${body.slice(mergeDanger.index)}`.replace(/\n{3,}/g, "\n\n");
    }
    return `${body.trimEnd()}\n\n${trimmedSection}\n`;
  }
  const start = match.index;
  const afterHeading = start + match[0].length;
  const rest = body.slice(afterHeading);
  const nextHeading = /^## /m.exec(rest);
  const end = nextHeading ? afterHeading + nextHeading.index : body.length;
  const before = body.slice(0, start);
  const after = body.slice(end);
  return `${before}${trimmedSection}\n\n${after}`.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export type RegenerateAfterHistoryChangeOptions = {
  repoPath: string;
  issueNumber: number;
  baseRef: string;
  defaultBranch: string;
  previousBody: string;
  details: EvidenceDetails;
  headRef?: string;
};

export type RegenerateAfterHistoryChangeResult = {
  bundle: EvidenceBundle;
  body: string;
  previousHeadSha: string | null;
  previousChangedFilesLine: string | null;
  regenerated: boolean;
};

export function extractEvidenceHeadSha(body: string): string | null {
  const match = body.match(/^\s*-?\s*Head SHA:\s*([0-9a-f]{40})\s*$/im);
  return match?.[1]?.toLowerCase() ?? null;
}

export function extractChangedFilesLine(body: string): string | null {
  const match = body.match(/^\s*-?\s*Changed files \(final diff\):\s*(.*)$/im);
  return match ? `- Changed files (final diff): ${match[1].trim()}` : null;
}

export function regeneratePrBodyAfterHistoryChange(
  options: RegenerateAfterHistoryChangeOptions,
): RegenerateAfterHistoryChangeResult {
  const bundle = generateEvidenceBundle(options.repoPath, {
    issueNumber: options.issueNumber,
    baseRef: options.baseRef,
    defaultBranch: options.defaultBranch,
    headRef: options.headRef,
  });
  const evidenceSection = renderEvidenceSection(bundle, options.details);
  const body = replaceEvidenceSection(options.previousBody, evidenceSection);
  return {
    bundle,
    body,
    previousHeadSha: extractEvidenceHeadSha(options.previousBody),
    previousChangedFilesLine: extractChangedFilesLine(options.previousBody),
    regenerated: body !== options.previousBody,
  };
}

type CliCommand = "preflight" | "evidence";

function parseCli(argv: string[]): { command: CliCommand; repoPath: string; flags: Map<string, string | true> } | null {
  if (argv.length < 2) return null;
  const command = argv[0];
  if (command !== "preflight" && command !== "evidence") return null;
  const repoPath = argv[1];
  const flags = new Map<string, string | true>();
  const valueFlags = new Set(["--issue", "--branch", "--title", "--remote", "--base", "--default-branch", "--head"]);
  const booleanFlags = new Set(["--allow-tracked-changes", "--json"]);
  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    if (booleanFlags.has(flag)) {
      flags.set(flag, true);
    } else if (valueFlags.has(flag)) {
      const value = argv[index + 1];
      if (value === undefined) return null;
      flags.set(flag, value);
      index += 1;
    } else {
      return null;
    }
  }
  return { command, repoPath, flags };
}

function requiredFlag(flags: Map<string, string | true>, flag: string): string {
  const value = flags.get(flag);
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${flag} is required`);
  return value;
}

function parseIssueNumber(raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("--issue must be a positive integer");
  return Number(raw);
}

function cliMain(argv = process.argv.slice(2)): number {
  const parsed = parseCli(argv);
  if (!parsed) {
    process.stderr.write(
      "usage: bun tooling/from-issue-preflight/from-issue-preflight.ts preflight <repo> --issue <n> [--branch <branch>] [--title <title>] [--remote origin] [--allow-tracked-changes] [--json]\n"
      + "       bun tooling/from-issue-preflight/from-issue-preflight.ts evidence <repo> --issue <n> --base <ref> --default-branch <branch> [--head HEAD] [--json]\n",
    );
    return 2;
  }
  const { command, repoPath, flags } = parsed;
  try {
    const issueNumber = parseIssueNumber(requiredFlag(flags, "--issue"));
    if (command === "preflight") {
      const branch = flags.get("--branch");
      const title = flags.get("--title");
      const remote = flags.get("--remote");
      const result = ensureIssueBranch(repoPath, {
        issueNumber,
        ...(typeof branch === "string" ? { branch } : {}),
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof remote === "string" ? { remote } : {}),
        allowTrackedChanges: flags.get("--allow-tracked-changes") === true,
      });
      if (flags.get("--json") === true) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.ok) {
        process.stdout.write(`${result.action}: ${result.detail} (head ${result.headSha})\n`);
      } else {
        process.stderr.write(`stopped [${result.outcome}]: ${result.detail}\nnext action: ${result.nextAction}\n`);
      }
      return result.ok ? 0 : 1;
    }

    const base = requiredFlag(flags, "--base");
    const defaultBranch = requiredFlag(flags, "--default-branch");
    const head = flags.get("--head");
    const bundle = generateEvidenceBundle(repoPath, {
      issueNumber,
      baseRef: base,
      defaultBranch,
      ...(typeof head === "string" ? { headRef: head } : {}),
    });
    if (flags.get("--json") === true) {
      process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
    } else {
      process.stdout.write(`Head SHA: ${bundle.headSha}\n${bundle.changedFilesLine}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(cliMain());
}
