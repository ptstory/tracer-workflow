import { readFileSync } from "node:fs";

import { formatCheckDiagnostic } from "./check-diagnostic";
import { classifyGoverningIssueReferences, type ClosingIssueReference } from "../tooling/lib/pr-binding";

const sections = ["Summary", "Evidence", "Merge Danger", "Docs"] as const;

type PullRequestEvent = {
  action?: string;
  review?: { state?: string };
  pull_request?: { number?: number; head?: { sha?: string }; draft?: boolean };
};

type GitHubPullRequest = { body?: string | null; head?: { sha?: string }; state?: string; draft?: boolean; base?: { repo?: { full_name?: string } } };
type GitHubIssue = { number?: number; state?: string; pull_request?: unknown; repository_url?: string };
type GitHubClosingReferencesResponse = {
  data?: { repository?: { pullRequest?: { closingIssuesReferences?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } | null } | null } | null };
  errors?: unknown[];
};

export type PullRequestFile = { filename: string; status: string };

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

// Test file names collected by the runners Tracer adopters use (Bun, Vitest, Jest, Playwright, pytest, go test).
const TEST_FILE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/;

// File statuses that put a test file at a path CI may not collect.
const NEW_PATH_STATUSES = new Set(["added", "renamed", "copied"]);

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

function evidenceLine(evidence: string, label: string): string | undefined {
  const match = evidence.match(new RegExp(`^[ \\t]*-?[ \\t]*${label}:[ \\t]*(.*)$`, "im"));
  return match?.[1].trim();
}

// True when the line names the path as a whole token, so a.test.ts is not satisfied by a.test.tsx or b/a.test.ts.
function namesPath(line: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w/-]|\\.\\w)`).test(line);
}

function validateNewTestFiles(evidence: string, files: PullRequestFile[]): string[] {
  const newTests = files.filter((file) => NEW_PATH_STATUSES.has(file.status) && isTestFile(file.filename)).map((file) => file.filename);
  if (!newTests.length) return [];
  const expected = `Evidence line 'New test files in CI:' naming ${newTests.join(", ")}`;
  const action = "name each added test file and link the current-head CI run whose runner output shows it executed";
  const line = evidenceLine(evidence, "New test files in CI");
  if (line === undefined) return [formatCheckDiagnostic(expected, "line missing", action)];
  const missing = newTests.filter((path) => !namesPath(line, path));
  if (missing.length) return [formatCheckDiagnostic(expected, `${missing.join(", ")} not named`, action)];
  if (!/https:\/\/\S+/.test(line)) {
    return [formatCheckDiagnostic("a CI run link on the 'New test files in CI:' line", "no https link", "link the current-head CI run whose runner output shows each added test file executed")];
  }
  return [];
}

function validateRealResponse(evidence: string): string[] {
  const line = evidenceLine(evidence, "Real response");
  if (line === undefined) return [];
  if (/^unverified\b/i.test(line)) {
    if (/^unverified:\s*\S/i.test(line)) return [];
  } else {
    const first = line.split(/\s+/)[0];
    const isLink = /^https:\/\/\S+$/.test(first);
    const isRepoPath = /^[\w.-]+(?:\/[\w.-]+)*\.[\w-]+$/.test(first);
    if (isLink || isRepoPath) return [];
  }
  return [formatCheckDiagnostic(
    "'Real response:' set to a repo path or https link to one real captured response, or 'unverified: <reason>'",
    line === "" ? "empty value" : line,
    "link the real response this change was run against, or state why it is unverified",
  )];
}

export function validatePrBody(body: string, headSha: string, files: PullRequestFile[] = []): string[] {
  const errors: string[] = [];
  if (!/\b(?:Fixes|Closes|Resolves)\s+(?:[\w.-]+\/[\w.-]+)?#\d+\b/i.test(body)) {
    errors.push(formatCheckDiagnostic("a Fixes/Closes/Resolves issue reference", "none", "add the governing issue reference"));
  }

  const headings = [...body.matchAll(/^## (Summary|Evidence|Merge Danger|Docs)\s*$/gm)];
  for (const section of sections) {
    if (!headings.some((heading) => heading[1] === section)) {
      errors.push(formatCheckDiagnostic(`a ## ${section} section`, "section missing", `add the required ${section} section`));
    }
  }

  const evidence = headings.find((heading) => heading[1] === "Evidence");
  if (evidence) {
    const start = evidence.index! + evidence[0].length;
    const end = body.slice(start).search(/^## /m);
    const content = body.slice(start, end < 0 ? undefined : start + end);
    const sha = content.match(/^\s*-?\s*Head SHA:\s*([0-9a-f]{40})\s*$/im)?.[1];
    if (!sha || sha.toLowerCase() !== headSha.toLowerCase()) {
      errors.push(formatCheckDiagnostic(`Evidence Head SHA ${headSha}`, sha ?? "missing or malformed", "regenerate evidence for this head and update the PR body"));
    }
    errors.push(...validateRealResponse(content), ...validateNewTestFiles(content, files));
  } else {
    errors.push(...validateNewTestFiles("", files));
  }
  return errors;
}

export async function fetchPullRequestMetadata(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<{ body: string | null; headSha: string; state: string; draft: boolean; baseRepository: string }> {
  const pullRequest = await fetchPullRequestBodyResponse(number, repository, token, apiUrl, fetcher);
  if (typeof pullRequest.head?.sha !== "string" || !/^[0-9a-f]{40}$/i.test(pullRequest.head.sha) || typeof pullRequest.state !== "string" || typeof pullRequest.draft !== "boolean" || typeof pullRequest.base?.repo?.full_name !== "string") {
    throw new Error(formatCheckDiagnostic("a live PR head SHA, state, and draft status", "metadata is missing or malformed", "verify the GitHub API response and retry"));
  }
  return { body: pullRequest.body ?? null, headSha: pullRequest.head.sha, state: pullRequest.state, draft: pullRequest.draft, baseRepository: pullRequest.base.repo.full_name };
}

async function fetchPullRequestBodyResponse(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<GitHubPullRequest> {
  let response: Response;
  try {
    response = await fetcher(`${apiUrl}/repos/${repository}/pulls/${number}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch {
    throw new Error(formatCheckDiagnostic("a successful GitHub API response", "request failed", "verify API access and retry"));
  }
  if (!response.ok) {
    throw new Error(formatCheckDiagnostic("HTTP 200 with the live PR body", `HTTP ${response.status}`, "verify GH_TOKEN has pull-requests: read access and the PR number is valid"));
  }
  let pullRequest: GitHubPullRequest;
  try {
    pullRequest = await response.json() as GitHubPullRequest;
  } catch {
    throw new Error(formatCheckDiagnostic("a valid GitHub PR response", "response body is invalid JSON", "verify the GitHub API response and retry"));
  }
  if (pullRequest === null || typeof pullRequest !== "object" || !Object.hasOwn(pullRequest, "body") || (pullRequest.body !== null && typeof pullRequest.body !== "string")) {
    throw new Error(formatCheckDiagnostic("a string or null PR body", "body is missing or has an invalid type", "verify the GitHub API response and retry"));
  }
  return pullRequest;
}

export async function fetchPullRequestBody(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<string | null> {
  const pullRequest = await fetchPullRequestBodyResponse(number, repository, token, apiUrl, fetcher);
  return pullRequest.body ?? null;
}

export async function fetchClosingIssueReferences(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<ClosingIssueReference[]> {
  const [owner, name] = repository.split("/");
  const references: ClosingIssueReference[] = [];
  let cursor: string | null = null;
  do {
    let response: Response;
    try {
      response = await fetcher(`${apiUrl.replace(/\/$/, "")}/graphql`, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({
          query: "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100,after:$cursor){nodes{number repository{name owner{login}}} pageInfo{hasNextPage endCursor}}}}}",
          variables: { owner, name, number, cursor },
        }),
      });
    } catch {
      throw new Error(formatCheckDiagnostic("a successful GitHub GraphQL response", "request failed", "verify API access and retry"));
    }
    if (!response.ok) throw new Error(formatCheckDiagnostic("HTTP 200 with live PR closing references", `HTTP ${response.status}`, "verify GH_TOKEN has issues: read and pull-requests: read access"));
    let result: GitHubClosingReferencesResponse;
    try {
      result = await response.json() as GitHubClosingReferencesResponse;
    } catch {
      throw new Error(formatCheckDiagnostic("valid GitHub closing-reference JSON", "response body is invalid JSON", "verify the GitHub API response and retry"));
    }
    const connection = result.data?.repository?.pullRequest?.closingIssuesReferences;
    if (result.errors?.length || !Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
      throw new Error(formatCheckDiagnostic("a complete PR closing-reference connection", "response is malformed or unavailable", "verify the GitHub API response and retry"));
    }
    for (const [index, candidate] of connection.nodes.entries()) {
      if (!candidate || typeof candidate !== "object") throw new Error(formatCheckDiagnostic("closing issue identity", `reference ${index} is malformed`, "verify the GitHub API response and retry"));
      const reference = candidate as Partial<ClosingIssueReference>;
      if (!Number.isSafeInteger(reference.number) || !reference.repository || typeof reference.repository.name !== "string" || !reference.repository.owner || typeof reference.repository.owner.login !== "string") {
        throw new Error(formatCheckDiagnostic("complete closing issue identity", `reference ${index} is malformed`, "verify the GitHub API response and retry"));
      }
      references.push(reference as ClosingIssueReference);
    }
    cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor ?? null : null;
    if (connection.pageInfo.hasNextPage && !cursor) throw new Error(formatCheckDiagnostic("a closing-reference pagination cursor", "missing cursor", "verify the GitHub API response and retry"));
  } while (cursor !== null);
  return references;
}

export async function fetchIssue(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<GitHubIssue> {
  let response: Response;
  try {
    response = await fetcher(`${apiUrl}/repos/${repository}/issues/${number}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch {
    throw new Error(formatCheckDiagnostic(`issue ${repository}#${number} lookup`, "request failed", "verify API access and retry"));
  }
  if (!response.ok) throw new Error(formatCheckDiagnostic(`HTTP 200 for issue ${repository}#${number}`, `HTTP ${response.status}`, "verify GH_TOKEN has issues: read access and the issue number is valid"));
  let issue: GitHubIssue;
  try {
    issue = await response.json() as GitHubIssue;
  } catch {
    throw new Error(formatCheckDiagnostic(`valid issue ${repository}#${number} JSON`, "response body is invalid JSON", "verify the GitHub API response and retry"));
  }
  if (!issue || typeof issue !== "object" || typeof issue.number !== "number" || typeof issue.state !== "string" || typeof issue.repository_url !== "string") {
    throw new Error(formatCheckDiagnostic(`complete issue ${repository}#${number} identity and state`, "response is malformed", "verify the GitHub API response and retry"));
  }
  return issue;
}

export async function validateIssueLinkage(
  body: string,
  references: ClosingIssueReference[],
  repository: string,
  fetchIssueRecord: (number: number) => Promise<GitHubIssue>,
): Promise<string[]> {
  const classification = classifyGoverningIssueReferences(references, repository, body);
  if (classification.kind !== "valid") return [formatCheckDiagnostic("one unambiguous same-repository closing issue", `${classification.kind}${classification.kind === "malformed" ? `: ${classification.detail}` : ""}`, "use one canonical closer and remove all unsafe or unverifiable closing targets")];
  try {
    const issue = await fetchIssueRecord(classification.issueNumber);
    const repositoryPath = issue.repository_url ? new URL(issue.repository_url).pathname.replace(/\/$/, "").replace(/^\/repos\//, "") : "";
    if (issue.number !== classification.issueNumber || repositoryPath.toLowerCase() !== repository.toLowerCase()) {
      return [formatCheckDiagnostic(`issue ${repository}#${classification.issueNumber}`, `GitHub returned ${repositoryPath}#${issue.number}`, "verify the issue belongs to this repository")];
    }
    if (issue.pull_request) return [formatCheckDiagnostic(`issue ${repository}#${classification.issueNumber}`, "the number identifies a pull request", "link a tracking issue, not a pull request")];
    if (issue.state !== "open") return [formatCheckDiagnostic(`open issue ${repository}#${classification.issueNumber}`, `state is ${issue.state}`, "use an existing open governing issue")];
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : formatCheckDiagnostic("a verifiable issue lookup", "request failed", "verify API access and retry")];
  }
}

export async function fetchPullRequestFiles(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<PullRequestFile[]> {
  const files: PullRequestFile[] = [];
  // GitHub lists at most 3,000 files for a pull request, so 30 pages of 100 is the ceiling.
  for (let page = 1; page <= 30; page++) {
    let response: Response;
    try {
      response = await fetcher(`${apiUrl}/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch {
      throw new Error(formatCheckDiagnostic("a successful GitHub API response", "request failed", "verify API access and retry"));
    }
    if (!response.ok) {
      throw new Error(formatCheckDiagnostic("HTTP 200 with the PR file list", `HTTP ${response.status}`, "verify GH_TOKEN has pull-requests: read access and the PR number is valid"));
    }
    let pageFiles: unknown;
    try {
      pageFiles = await response.json();
    } catch {
      pageFiles = undefined;
    }
    if (!Array.isArray(pageFiles) || !pageFiles.every((file) => file && typeof file.filename === "string" && typeof file.status === "string")) {
      throw new Error(formatCheckDiagnostic("a list of PR files with filename and status", "invalid file list", "verify the GitHub API response and retry"));
    }
    files.push(...pageFiles.map((file) => ({ filename: file.filename as string, status: file.status as string })));
    if (pageFiles.length < 100) break;
  }
  return files;
}

async function main(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    console.error(formatCheckDiagnostic("GITHUB_EVENT_PATH to name a pull request event", "unset", "run this check in a GitHub Actions pull_request job"));
    process.exitCode = 2;
    return;
  }

  let event: PullRequestEvent;
  try {
    event = JSON.parse(readFileSync(eventPath, "utf8")) as PullRequestEvent;
  } catch {
    console.error(formatCheckDiagnostic("a readable pull request event", "event file is missing or invalid JSON", "restore the GitHub Actions event file and rerun"));
    process.exitCode = 2;
    return;
  }

  const number = event.pull_request?.number;
  const eventSha = event.pull_request?.head?.sha;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0 || typeof eventSha !== "string" || !/^[0-9a-f]{40}$/i.test(eventSha)) {
    console.error(formatCheckDiagnostic("a positive PR number and a 40-character head SHA", `number=${String(number)}, head SHA=${String(eventSha)}`, "run this check with a valid pull request event"));
    process.exitCode = 2;
    return;
  }

  if (event.action === "submitted" || event.action === "edited" || event.action === "dismissed") {
    const reviewPath = event.review?.state === "approved" ? "review approved" : "review authorization changed";
    console.log(`pull request body and linkage unchanged; ${reviewPath} is informational`);
    return;
  }

  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const apiUrl = process.env.GITHUB_API_URL;
  if (!repository || !token || !apiUrl || !/^https?:\/\//.test(apiUrl) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    console.error(formatCheckDiagnostic("a valid GITHUB_REPOSITORY, GH_TOKEN, and GITHUB_API_URL", `repository=${repository ? "set" : "unset"}, token=${token ? "set" : "unset"}, API URL=${apiUrl ? "set" : "unset"}`, "configure the trusted PR-body job with contents, pull-requests, and issues read access"));
    process.exitCode = 2;
    return;
  }

  let metadata: { body: string | null; headSha: string; state: string; draft: boolean; baseRepository: string };
  let references: ClosingIssueReference[];
  let files: PullRequestFile[];
  try {
    metadata = await fetchPullRequestMetadata(number, repository, token, apiUrl);
    references = await fetchClosingIssueReferences(number, repository, token, apiUrl);
    files = await fetchPullRequestFiles(number, repository, token, apiUrl);
  } catch (error) {
    console.error(error instanceof Error ? error.message : formatCheckDiagnostic("live PR metadata, closing references, and files", "request failed", "verify API access and retry"));
    process.exitCode = 2;
    return;
  }

  if (metadata.state !== "open") {
    console.error(formatCheckDiagnostic("an open pull request", `state is ${metadata.state}`, "check only open pull requests"));
    process.exitCode = 1;
    return;
  }
  if (metadata.headSha.toLowerCase() !== eventSha.toLowerCase()) {
    console.error(formatCheckDiagnostic(`live PR head SHA ${eventSha}`, metadata.headSha, "rerun validation for the current PR head"));
    process.exitCode = 2;
    return;
  }
  if (metadata.baseRepository.toLowerCase() !== repository.toLowerCase()) {
    console.error(formatCheckDiagnostic(`base repository ${repository}`, metadata.baseRepository, "only validate PRs targeting this repository"));
    process.exitCode = 1;
    return;
  }

  const errors = validatePrBody(metadata.body ?? "", metadata.headSha, files);
  errors.push(...await validateIssueLinkage(metadata.body ?? "", references, repository, (issueNumber) => fetchIssue(issueNumber, repository, token, apiUrl)));
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  console.log(`PR body and issue linkage passed for live head ${metadata.headSha}`);
}

if (import.meta.main) {
  await main();
}
