import {
  fetchClosingIssueReferences,
  fetchIssue,
  fetchPullRequestFiles,
  fetchPullRequestMetadata,
  validateIssueLinkage,
  validatePrBody,
  type PullRequestFile,
} from "./check-pr-body";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export function eventPullRequestNumber(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const record = event as { pull_request?: { number?: unknown }; workflow_run?: { pull_requests?: Array<{ number?: unknown }>; head_sha?: unknown }; after?: unknown };
  const workflowRunNumber = record.workflow_run?.pull_requests?.[0]?.number;
  const number = record.pull_request?.number ?? workflowRunNumber;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : null;
}

type LivePullRequestResult = {
  repository: string;
  number: number;
  headSha: string;
  errors: string[];
};

export async function validateLivePullRequest(
  number: number,
  repository: string,
  token: string,
  apiUrl: string,
  fetcher: Fetcher = fetch,
): Promise<LivePullRequestResult> {
  const [metadata, references, files] = await Promise.all([
    fetchPullRequestMetadata(number, repository, token, apiUrl, fetcher),
    fetchClosingIssueReferences(number, repository, token, apiUrl, fetcher),
    fetchPullRequestFiles(number, repository, token, apiUrl, fetcher),
  ]);
  const errors: string[] = [];
  if (metadata.state !== "open") errors.push(`Expected: an open pull request; found: state is ${metadata.state}; action: check only open pull requests`);
  if (metadata.baseRepository.toLowerCase() !== repository.toLowerCase()) {
    errors.push(`Expected: base repository ${repository}; found: ${metadata.baseRepository}; action: only validate pull requests targeting this repository`);
  }
  errors.push(...validatePrBody(metadata.body ?? "", metadata.headSha, files as PullRequestFile[]));
  errors.push(...await validateIssueLinkage(metadata.body ?? "", references, repository, (issueNumber) => fetchIssue(issueNumber, repository, token, apiUrl, fetcher)));
  return { repository, number, headSha: metadata.headSha, errors };
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const apiUrl = process.env.GITHUB_API_URL;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  let event: unknown;
  try {
    if (!eventPath) throw new Error("missing event path");
    event = JSON.parse(await Bun.file(eventPath).text());
  } catch {
    console.error("Expected: a readable GitHub event payload; found: event path missing or invalid; action: rerun the trusted PR-body workflow");
    process.exitCode = 2;
    return;
  }
  let number = eventPullRequestNumber(event);
  const eventRecord = event as { repository?: { full_name?: string }; workflow_run?: { head_sha?: unknown }; after?: unknown };
  const baseRepository = eventRecord.repository?.full_name;
  if (!repository || (baseRepository && repository.toLowerCase() !== baseRepository.toLowerCase()) || !token || !apiUrl || !/^https?:\/\//.test(apiUrl) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    console.error("Expected: repository, read-only token, and API URL; found: missing or malformed input; action: run the trusted validator from a PR-related event");
    process.exitCode = 2;
    return;
  }
  if (number === null) {
    const commitSha = typeof eventRecord.workflow_run?.head_sha === "string" ? eventRecord.workflow_run.head_sha : typeof eventRecord.after === "string" ? eventRecord.after : "";
    if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
      console.error("Expected: a PR number or 40-character event commit SHA; found: neither was available; action: provide a PR-related event payload");
      process.exitCode = 2;
      return;
    }
    try {
      const response = await fetch(`${apiUrl.replace(/\/$/, "")}/repos/${repository}/commits/${commitSha}/pulls?per_page=100`, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const associated = await response.json() as Array<{ number?: unknown; state?: unknown; base?: { repo?: { full_name?: unknown } } }>;
      const matches = associated.filter((pull) => Number.isSafeInteger(pull.number) && pull.state === "open" && pull.base?.repo?.full_name === repository);
      if (matches.length !== 1 || typeof matches[0]?.number !== "number") throw new Error(`expected one open same-repository PR for event SHA; found ${matches.length}`);
      number = matches[0].number;
    } catch (error) {
      console.error(`Expected: one open same-repository PR for event SHA; found: ${error instanceof Error ? error.message : "lookup failed"}; action: rerun after the PR association is available`);
      process.exitCode = 2;
      return;
    }
  }
  try {
    const result = await validateLivePullRequest(number, repository, token, apiUrl);
    if (result.errors.length) {
      for (const error of result.errors) console.error(error);
      process.exitCode = 1;
      return;
    }
    console.log(`PR body and issue linkage passed for live head ${result.headSha}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Expected: verifiable live PR linkage; found: request failed; action: verify GitHub read access and retry");
    process.exitCode = 2;
  }
}

if (import.meta.main) await main();
