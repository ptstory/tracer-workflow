import {
  fetchClosingIssueReferences,
  fetchIssue,
  fetchPullRequestFiles,
  fetchPullRequestMetadata,
  validateIssueLinkage,
  validatePrBody,
  type PullRequestFile,
} from "./check-pr-body";

import { formatCheckDiagnostic } from "./check-diagnostic";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

type PullRequestEvent = {
  pull_request?: { number?: unknown; head?: { sha?: unknown } };
  workflow_run?: { pull_requests?: Array<{ number?: unknown }>; head_sha?: unknown };
  after?: unknown;
};

type LivePullRequestResult = {
  repository: string;
  number: number;
  headSha: string;
  errors: string[];
};

export function eventPullRequestNumber(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const record = event as PullRequestEvent;
  const workflowRunNumber = record.workflow_run?.pull_requests?.[0]?.number;
  const number = record.pull_request?.number ?? workflowRunNumber;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function eventPullRequestHeadSha(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const record = event as PullRequestEvent;
  const sha = record.pull_request?.head?.sha ?? record.workflow_run?.head_sha ?? record.after;
  return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

export async function validateLivePullRequest(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
  expectedHeadSha?: string,
): Promise<LivePullRequestResult> {
  const [metadata, references, files] = await Promise.all([
    fetchPullRequestMetadata(number, repository, token, apiUrl, fetcher),
    fetchClosingIssueReferences(number, repository, token, apiUrl, fetcher),
    fetchPullRequestFiles(number, repository, token, apiUrl, fetcher),
  ]);
  const errors: string[] = [];
  if (metadata.state !== "open") errors.push(formatCheckDiagnostic("an open pull request", `state is ${metadata.state}`, "check only open pull requests"));
  if (metadata.baseRepository.toLowerCase() !== repository.toLowerCase()) {
    errors.push(formatCheckDiagnostic(`base repository ${repository}`, metadata.baseRepository, "only validate pull requests targeting this repository"));
  }
  if (expectedHeadSha && metadata.headSha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    errors.push(formatCheckDiagnostic(`live PR head SHA ${expectedHeadSha}`, metadata.headSha, "rerun validation for the current PR head"));
  }
  errors.push(...validatePrBody(metadata.body ?? "", metadata.headSha, files as PullRequestFile[]));
  errors.push(...await validateIssueLinkage(metadata.body ?? "", references, repository, (issueNumber) => fetchIssue(issueNumber, repository, token, apiUrl, fetcher)));
  return { repository, number, headSha: metadata.headSha, errors };
}

async function resolvePullRequestNumber(event: PullRequestEvent, repository: string, token: string, apiUrl: string): Promise<number> {
  const sha = eventPullRequestHeadSha(event);
  if (!sha) throw new Error(formatCheckDiagnostic("a pull-request event head SHA", "missing or malformed", "provide a PR-related event payload"));
  let response: Response;
  try {
    response = await fetch(`${apiUrl.replace(/\/$/, "")}/repos/${repository}/commits/${sha}/pulls?per_page=100`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch {
    throw new Error(formatCheckDiagnostic("one open same-repository PR for event SHA", "request failed", "rerun after the PR association is available"));
  }
  if (!response.ok) throw new Error(formatCheckDiagnostic("one open same-repository PR for event SHA", `HTTP ${response.status}`, "verify read-only GitHub API access and retry"));
  const associated = await response.json() as Array<{ number?: unknown; state?: unknown; base?: { repo?: { full_name?: unknown } } }>;
  const matches = associated.filter((pull) => Number.isSafeInteger(pull.number) && pull.state === "open" && pull.base?.repo?.full_name === repository);
  if (matches.length !== 1 || typeof matches[0]?.number !== "number") {
    throw new Error(formatCheckDiagnostic("one open same-repository PR for event SHA", `${matches.length} matches`, "rerun after the PR association is available"));
  }
  return matches[0].number;
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const apiUrl = process.env.GITHUB_API_URL;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  let event: PullRequestEvent;
  try {
    if (!eventPath) throw new Error("missing event path");
    event = JSON.parse(await Bun.file(eventPath).text()) as PullRequestEvent;
  } catch {
    console.error(formatCheckDiagnostic("a readable GitHub event payload", "event path missing or invalid", "rerun the trusted PR-body workflow"));
    process.exitCode = 2;
    return;
  }
  if (!repository || !token || !apiUrl || !/^https?:\/\//.test(apiUrl) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    console.error(formatCheckDiagnostic("repository, read-only token, and API URL", "missing or malformed input", "run the trusted validator from a PR-related event"));
    process.exitCode = 2;
    return;
  }
  let number = eventPullRequestNumber(event);
  try {
    if (number === null) number = await resolvePullRequestNumber(event, repository, token, apiUrl);
    const expectedHeadSha = eventPullRequestHeadSha(event) ?? undefined;
    const result = await validateLivePullRequest(number, repository, token, apiUrl, fetch, expectedHeadSha);
    if (result.errors.length) {
      for (const error of result.errors) console.error(error);
      process.exitCode = 1;
      return;
    }
    console.log(`PR body and issue linkage passed for live head ${result.headSha}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : formatCheckDiagnostic("verifiable live PR linkage", "request failed", "verify read-only API access and retry"));
    process.exitCode = 2;
  }
}

if (import.meta.main) await main();
