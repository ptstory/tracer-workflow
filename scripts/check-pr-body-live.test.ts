import { describe, expect, test } from "bun:test";
import { fetchClosingIssueReferences as fetchBoundClosingReferences, fetchIssue } from "./check-pr-body";
import { eventPullRequestNumber, validateLivePullRequest } from "./check-pr-body-live";

const repository = "ptstory/tracer-workflow";
const apiUrl = "https://api.github.test";
const token = "test-token";
const headSha = "b".repeat(40);
const body = `Closes #160

## Summary

A test diagram.

## Evidence

- Head SHA: ${headSha}

## Merge Danger

Door: two-way

## Docs

No docs needed for this fixture.
`;
const reference = { number: 160, repository: { name: "tracer-workflow", owner: { login: "ptstory" } } };
const pr = {
  body,
  head: { sha: headSha },
  state: "open",
  draft: false,
  base: { repo: { full_name: repository } },
};
const issue = {
  number: 160,
  state: "open",
  repository_url: `${apiUrl}/repos/${repository}`,
};

type FetchRequest = { url: string; init?: RequestInit };
type Fixture = { pr?: unknown; closingIssues?: unknown[]; issue?: unknown; issueStatus?: number; prStatus?: number };

function fixtureFetcher(fixture: Fixture, requests: FetchRequest[]) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    requests.push({ url, init });
    if (url === `${apiUrl}/repos/${repository}/pulls/241`) {
      return new Response(JSON.stringify(fixture.pr ?? pr), { status: fixture.prStatus ?? 200 });
    }
    if (url === `${apiUrl}/repos/${repository}/issues/160`) {
      return new Response(JSON.stringify(fixture.issue ?? issue), { status: fixture.issueStatus ?? 200 });
    }
    if (url.startsWith(`${apiUrl}/repos/${repository}/pulls/241/files?`)) {
      return new Response("[]", { status: 200 });
    }
    if (url === `${apiUrl}/graphql`) {
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: {
        nodes: fixture.closingIssues ?? [reference],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
}

describe("event transition coverage", () => {
  test("resolves pull-request, review, and PR-linked workflow events only", () => {
    expect(eventPullRequestNumber({ pull_request: { number: 241 } })).toBe(241);
    expect(eventPullRequestNumber({ workflow_run: { pull_requests: [{ number: 241 }] } })).toBe(241);
    expect(eventPullRequestNumber({ workflow_run: { pull_requests: [] }, after: "b".repeat(40) })).toBeNull();
    expect(eventPullRequestNumber({ issue: { number: 241, pull_request: { url: "https://api.github.test/pulls/241" } } })).toBeNull();
    expect(eventPullRequestNumber({ issue: { number: 241 } })).toBeNull();
    expect(eventPullRequestNumber({ issue: { number: "241" } })).toBeNull();
    expect(eventPullRequestNumber(null)).toBeNull();
  });
});

describe("live PR body and issue linkage", () => {
  test("uses the actual GitHub issue and closing-reference APIs", async () => {
    const requests: FetchRequest[] = [];
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({}, requests));
    expect(result.errors).toEqual([]);
    const issueRequest = requests.find(({ url }) => url.endsWith("/issues/160"));
    expect(issueRequest).toBeDefined();
    const issueResponse = await fetchIssue(160, repository, token, apiUrl, async (input, init) => {
      expect(String(input)).toBe(`${apiUrl}/repos/${repository}/issues/160`);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
      return new Response(JSON.stringify(issue), { status: 200 });
    });
    expect(issueResponse).toEqual(issue);
    const closingReferences = await fetchBoundClosingReferences(241, repository, token, apiUrl, async (input, init) => {
      expect(String(input)).toBe(`${apiUrl}/graphql`);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: {
        nodes: [reference],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } }), { status: 200 });
    });
    expect(closingReferences).toEqual([reference]);
  });

  test("passes only after reading live PR metadata, closing references, files, and issue state", async () => {
    const requests: FetchRequest[] = [];
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({}, requests));
    expect(result).toEqual({ repository, number: 241, headSha, errors: [] });
    expect(requests.map(({ url }) => url)).toEqual([
      `${apiUrl}/repos/${repository}/pulls/241`,
      `${apiUrl}/graphql`,
      `${apiUrl}/repos/${repository}/pulls/241/files?per_page=100&page=1`,
      `${apiUrl}/repos/${repository}/issues/160`,
    ]);
    expect(new Headers(requests[3].init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
  });

  test("rejects wrong PR base, stale body SHA, non-open issue, and PR masquerading as issue", async () => {
    const wrongBase = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ pr: { ...pr, base: { repo: { full_name: "other/repo" } } } }, []));
    expect(wrongBase.errors.join(" ")).toContain("only validate pull requests targeting this repository");
    const staleHead = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ pr: { ...pr, head: { sha: "c".repeat(40) } } }, []));
    expect(staleHead.errors.join(" ")).toContain("Evidence Head SHA");
    const closed = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ issue: { ...issue, state: "closed" } }, []));
    expect(closed.errors.join(" ")).toContain("state is closed");
    const pullRequestNumber = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ issue: { ...issue, pull_request: { url: "https://api.github.test/repos/ptstory/tracer-workflow/pulls/160" } } }, []));
    expect(pullRequestNumber.errors.join(" ")).toContain("identifies a pull request");
  });

  test("rejects every extra or foreign issue target reported by GitHub", async () => {
    const extra = { number: 161, repository: { name: "tracer-workflow", owner: { login: "ptstory" } } };
    const multiple = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({
      pr: { ...pr, body: body.replace("Closes #160", "Closes #160\\nThis fixes #161") },
      closingIssues: [reference, extra],
    }, []));
    expect(multiple.errors.join(" ")).toContain("ambiguous");
    const foreign = { number: 160, repository: { name: "repo", owner: { login: "other" } } };
    const crossRepo = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({
      pr: { ...pr, body: body.replace("Closes #160", "Closes other/repo#160") },
      closingIssues: [foreign],
    }, []));
    expect(crossRepo.errors.join(" ")).toContain("unsupported");
  });

  test("fails closed on issue 404, permission, and rate-limit responses", async () => {
    for (const status of [403, 404, 429]) {
      const requests: FetchRequest[] = [];
      const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ issueStatus: status }, requests));
      expect(result.errors.join(" ")).toContain(`found: HTTP ${status}`);
    }
  });

  test("fails closed on non-open PRs and malformed GitHub metadata", async () => {
    const closedPr = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ pr: { ...pr, state: "closed" } }, []));
    expect(closedPr.errors.join(" ")).toContain("an open pull request");
    await expect(validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ pr: { body, head: { sha: headSha } } }, [])))
      .rejects.toThrow("metadata is missing or malformed");
  });
});
