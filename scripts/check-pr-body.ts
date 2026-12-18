import { readFileSync } from "node:fs";

import { formatCheckDiagnostic } from "./check-diagnostic";

const sections = ["Summary", "Evidence", "Merge Danger", "Docs"] as const;

type PullRequestEvent = {
  pull_request?: { number?: number; head?: { sha?: string } };
};

type GitHubPullRequest = { body?: string | null };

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

export async function fetchPullRequestBody(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string | null> {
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
  return pullRequest.body;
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
  const sha = event.pull_request?.head?.sha;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0 || typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) {
    console.error(formatCheckDiagnostic("a positive PR number and a 40-character head SHA", `number=${String(number)}, head SHA=${String(sha)}`, "run this check with a valid pull request event"));
    process.exitCode = 2;
    return;
  }

  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const apiUrl = process.env.GITHUB_API_URL;
  if (!repository || !token || !apiUrl || !/^https?:\/\//.test(apiUrl) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    console.error(formatCheckDiagnostic("a valid GITHUB_REPOSITORY, GH_TOKEN, and GITHUB_API_URL", `repository=${repository ? "set" : "unset"}, token=${token ? "set" : "unset"}, API URL=${apiUrl ? "set" : "unset"}`, "configure the pull_request job with pull-requests: read and GH_TOKEN"));
    process.exitCode = 2;
    return;
  }

  let body: string | null;
  try {
    body = await fetchPullRequestBody(number, repository, token, apiUrl);
  } catch (error) {
    console.error(error instanceof Error ? error.message : formatCheckDiagnostic("a live PR body from GitHub", "request failed", "verify API access and retry"));
    process.exitCode = 2;
    return;
  }

  let files: PullRequestFile[];
  try {
    files = await fetchPullRequestFiles(number, repository, token, apiUrl);
  } catch (error) {
    console.error(error instanceof Error ? error.message : formatCheckDiagnostic("the PR file list from GitHub", "request failed", "verify API access and retry"));
    process.exitCode = 2;
    return;
  }

  const errors = validatePrBody(body ?? "", sha, files);
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  console.log(`PR body contract passed for event head ${sha}`);
}

if (import.meta.main) {
  await main();
}
