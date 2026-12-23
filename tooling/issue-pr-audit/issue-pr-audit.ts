import { execFileSync } from "node:child_process";

type AuditStatus = "pass" | "fail" | "unverifiable" | "pending";
type ClosingReference = { number: number; url: string; repository: string };
type IssueState = { number: number; state: string; url: string; isPullRequest: boolean };

type AuditInput = {
  repository: string;
  prNumber: number;
  prUrl: string;
  prState: "OPEN" | "CLOSED" | "MERGED";
  mergedAt: string | null;
  baseBranch: string;
  defaultBranch: string;
  references: ClosingReference[] | null;
  issues: Map<number, IssueState | null>;
  dispositionComments: string[] | null;
  successorExists: boolean | null;
  now?: number;
  propagationWindowMs?: number;
};

type AuditResult = {
  status: AuditStatus;
  repository: string;
  pr: string;
  issueUrls: string[];
  reason: string;
};

function result(input: AuditInput, status: AuditStatus, issueUrls: string[], reason: string): AuditResult {
  return { status, repository: input.repository, pr: input.prUrl, issueUrls, reason };
}

function dispositionTarget(comments: string[], repository: string): { kind: "pull" | "issue"; number: number } | null {
  const records = comments.filter((body) => /^## Superseded PR disposition\s*$/m.test(body));
  if (records.length !== 1) return null;
  const match = records[0].match(/^(?:successor-pr|follow-up-issue):\s*https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)\s*$/m);
  if (!match || match[1].toLowerCase() !== repository.toLowerCase()) return null;
  const number = Number(match[3]);
  return Number.isSafeInteger(number) && number > 0 ? { kind: match[2] === "pull" ? "pull" : "issue", number } : null;
}

export function auditIssuePr(input: AuditInput): AuditResult {
  const knownRefs = input.references;
  if (knownRefs === null) return result(input, "unverifiable", [], "GitHub closing-reference data could not be read or validated.");
  const urls = knownRefs.map((reference) => reference.url);
  if (knownRefs.some((reference) => !Number.isSafeInteger(reference.number) || reference.number <= 0 || !reference.url || !reference.repository)) {
    return result(input, "unverifiable", urls, "One or more closing issue references have incomplete identity data.");
  }
  if (knownRefs.some((reference) => reference.repository.toLowerCase() !== input.repository.toLowerCase())) {
    return result(input, "fail", urls, "The PR has a foreign-repository closing target.");
  }
  if (input.prState === "OPEN") return result(input, "pending", urls, "The pull request is still open; no closure outcome is expected yet.");

  if (input.prState === "CLOSED") {
    if (input.mergedAt) return result(input, "unverifiable", urls, "GitHub reports a closed PR with a merge timestamp but no merged state.");
    const target = knownRefs.length === 1 ? knownRefs[0] : null;
    if (!target) return result(input, "fail", urls, "The superseded PR does not have exactly one identifiable original tracking issue.");
    const issue = input.issues.get(target.number);
    if (issue === undefined || issue === null) return result(input, "unverifiable", urls, `Could not verify that the original issue ${target.url} remains open.`);
    if (issue.isPullRequest) return result(input, "fail", urls, `The original target ${target.url} is a pull request, not an issue.`);
    if (issue.state !== "open") return result(input, "fail", urls, `The superseded PR's original issue is ${issue.state}; closed-unmerged PRs must not close it.`);
    if (input.dispositionComments === null) return result(input, "unverifiable", urls, "Could not read the durable supersession disposition comments.");
    const disposition = dispositionTarget(input.dispositionComments, input.repository);
    if (!disposition) return result(input, "fail", urls, "No unique durable disposition names a same-repository successor PR or follow-up issue.");
    if (input.successorExists === null) return result(input, "unverifiable", urls, "Could not read the named successor or follow-up artifact.");
    if (!input.successorExists) return result(input, "fail", urls, "The durable disposition names an artifact that does not exist.");
    return result(input, "pass", urls, `The superseded PR names an existing ${disposition.kind === "pull" ? "successor PR" : "follow-up issue"}, and the original issue remains open (${issue.url}).`);
  }

  if (!input.mergedAt) return result(input, "unverifiable", urls, "GitHub reports merged state without a merge timestamp.");
  if (input.baseBranch !== input.defaultBranch) return result(input, "pending", urls, `The PR merged into non-default branch ${input.baseBranch}; default-branch issue closure is not established.`);
  if (knownRefs.length !== 1) return result(input, "fail", urls, `A default-branch merge must have exactly one closing issue target; found ${knownRefs.length}.`);
  const reference = knownRefs[0];
  const issue = input.issues.get(reference.number);
  if (issue === undefined || issue === null) return result(input, "unverifiable", urls, `Could not read the merged PR's target issue ${reference.url}.`);
  if (issue.isPullRequest) return result(input, "fail", urls, `The merged PR target ${reference.url} is a pull request, not an issue.`);
  if (issue.state === "closed") return result(input, "pass", urls, `The default-branch merge's intended issue is closed (${issue.url}).`);
  if (issue.state !== "open") return result(input, "unverifiable", urls, `The intended issue returned unsupported state ${issue.state} (${issue.url}).`);
  const elapsed = (input.now ?? Date.now()) - Date.parse(input.mergedAt);
  const propagationWindow = input.propagationWindowMs ?? 24 * 60 * 60 * 1000;
  return elapsed <= propagationWindow
    ? result(input, "pending", urls, `The intended issue remains open within the GitHub closure-propagation window (${issue.url}); rerun this read-only audit.`)
    : result(input, "fail", urls, `The default-branch merge is older than the closure-propagation window, but its intended issue remains open (${issue.url}).`);
}

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function ghJson<T>(args: string[]): T {
  return JSON.parse(gh(args)) as T;
}

function parseArgs(argv: string[]): { repository: string; prNumber: number } {
  let repository = "";
  let prNumber = 0;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--repo") repository = argv[++index] ?? "";
    else if (argv[index] === "--pr") prNumber = Number(argv[++index]);
    else throw new Error(`unknown argument: ${argv[index]}`);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("usage: bun tooling/issue-pr-audit/issue-pr-audit.ts --repo <owner/repo> --pr <number>");
  }
  return { repository, prNumber };
}

type GitHubPr = { number: number; state: "OPEN" | "CLOSED" | "MERGED"; mergedAt: string | null; baseRefName: string; url: string; closingIssuesReferences: Array<{ number: number; url: string; repository: { nameWithOwner?: string; name: string; owner: { login: string } } }> };
type GitHubIssue = { number: number; state: string; url: string; pull_request?: unknown };
type GitHubComment = { body: string };

function paginatedJsonLines<T>(args: string[]): T[] {
  const output = gh([...args, "--jq", ".[]"]);
  return output.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
}

function main(): void {
  const { repository, prNumber } = parseArgs(process.argv.slice(2));
  const pr = ghJson<GitHubPr>(["pr", "view", String(prNumber), "--repo", repository, "--json", "number,state,mergedAt,baseRefName,url,closingIssuesReferences"]);
  const defaultBranch = ghJson<{ defaultBranchRef: { name: string } }>(["repo", "view", repository, "--json", "defaultBranchRef"]).defaultBranchRef.name;
  const references = Array.isArray(pr.closingIssuesReferences)
    ? pr.closingIssuesReferences.map((reference) => ({ number: reference.number, url: reference.url, repository: reference.repository.nameWithOwner ?? `${reference.repository.owner.login}/${reference.repository.name}` }))
    : null;
  const issues = new Map<number, IssueState | null>();
  for (const reference of references ?? []) {
    const issueNumber = reference.number;
    const issueUrl = reference.url;
    try {
      const issue = ghJson<GitHubIssue>(["api", `repos/${repository}/issues/${issueNumber}`]);
      const state = { number: issue.number, state: issue.state, url: issue.url || issueUrl, isPullRequest: issue.pull_request !== undefined };
      issues.set(issueNumber, state);
    } catch {
      issues.set(issueNumber, null);
    }
  }
  let dispositionComments: string[] | null = null;
  let successorExists: boolean | null = null;
  if (pr.state === "CLOSED" && !pr.mergedAt) {
    try {
      dispositionComments = paginatedJsonLines<GitHubComment>(["api", "--paginate", `repos/${repository}/issues/${prNumber}/comments`])
        .map((comment) => comment.body);
      const target = dispositionTarget(dispositionComments, repository);
      if (target) {
        try {
          if (target.kind === "pull") gh(["api", `repos/${repository}/pulls/${target.number}`]);
          else gh(["api", `repos/${repository}/issues/${target.number}`]);
          successorExists = true;
        } catch {
          successorExists = false;
        }
      } else successorExists = false;
    } catch {
      dispositionComments = null;
    }
  }
  const resultValue = auditIssuePr({
    repository,
    prNumber,
    prUrl: pr.url,
    prState: pr.state,
    mergedAt: pr.mergedAt,
    baseBranch: pr.baseRefName,
    defaultBranch,
    references,
    issues,
    dispositionComments,
    successorExists,
  });
  process.stdout.write(`${JSON.stringify(resultValue, null, 2)}\n`);
  if (resultValue.status === "fail" || resultValue.status === "unverifiable") process.exitCode = 1;
}

if (import.meta.main) main();

export type { AuditInput, AuditResult, ClosingReference, IssueState };
