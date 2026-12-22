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
  const record = event as { pull_request?: { number?: unknown }; issue?: { number?: unknown }; repository?: { full_name?: string } };
  const number = record.pull_request?.number ?? record.issue?.number;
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
  const number = eventPullRequestNumber(event);
  const baseRepository = (event as { repository?: { full_name?: string } }).repository?.full_name;
  if (!repository || !baseRepository || repository.toLowerCase() !== baseRepository.toLowerCase() || !token || !apiUrl || !/^https?:\/\//.test(apiUrl) || !/^[\w.-]+\/[\w.-]+$/.test(repository) || number === null) {
    console.error("Expected: repository, read-only token, API URL, and PR number; found: missing or malformed input; action: run the trusted PR-body validator from a pull_request or pull_request_review event");
    process.exitCode = 2;
    return;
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
