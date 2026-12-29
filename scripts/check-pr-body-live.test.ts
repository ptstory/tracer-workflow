import { describe, expect, test } from "bun:test";
import { eventPullRequestHeadSha, eventPullRequestNumber, validateLivePullRequest } from "./check-pr-body-live";

type ClosingReference = { number: number; repository: { name: string; owner: { login: string } } };
type RequestRecord = { url: string; init?: RequestInit };
type Fixture = { body?: string; closingIssues?: ClosingReference[]; issueStatus?: number; extraIssue?: boolean };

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
const reference: ClosingReference = { number: 160, repository: { name: "tracer-workflow", owner: { login: "ptstory" } } };
const issue = { number: 160, state: "open", repository_url: `${apiUrl}/repos/${repository}` };

function fixtureFetcher(fixture: Fixture, requests: RequestRecord[]) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    requests.push({ url, init });
    if (url === `${apiUrl}/repos/${repository}/pulls/241`) {
      return new Response(JSON.stringify({
        body: fixture.body ?? body,
        head: { sha: headSha },
        state: "open",
        draft: false,
        base: { repo: { full_name: repository } },
      }));
    }
    if (url.startsWith(`${apiUrl}/repos/${repository}/pulls/241/files?`)) return new Response("[]");
    if (url === `${apiUrl}/repos/${repository}/issues/160`) return new Response(JSON.stringify(issue), { status: fixture.issueStatus ?? 200 });
    if (url === `${apiUrl}/graphql`) {
      const refs = fixture.closingIssues ?? [reference];
      return new Response(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: {
        nodes: fixture.extraIssue ? [...refs, { ...reference, number: 161 }] : refs,
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } }));
    }
    throw new Error(`Unexpected request: ${url}`);
  };
}

describe("trusted live PR body and issue linkage", () => {
  test("resolves the PR and head from pull-request and workflow-run events", () => {
    expect(eventPullRequestNumber({ pull_request: { number: 241 } })).toBe(241);
    expect(eventPullRequestNumber({ workflow_run: { pull_requests: [{ number: 241 }] } })).toBe(241);
    expect(eventPullRequestHeadSha({ pull_request: { head: { sha: headSha } } })).toBe(headSha);
    expect(eventPullRequestHeadSha({ workflow_run: { head_sha: headSha } })).toBe(headSha);
    expect(eventPullRequestNumber({ issue: { number: 241 } })).toBeNull();
  });

  test("passes one live, open, same-repository closing issue", async () => {
    const requests: RequestRecord[] = [];
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({}, requests));
    expect(result).toEqual({ repository, number: 241, headSha, errors: [] });
    expect(requests.map(({ url }) => url)).toEqual([
      `${apiUrl}/repos/${repository}/pulls/241`,
      `${apiUrl}/graphql`,
      `${apiUrl}/repos/${repository}/pulls/241/files?per_page=100&page=1`,
      `${apiUrl}/repos/${repository}/issues/160`,
    ]);
    expect(new Headers(requests[0].init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
  });

  test("rejects a missing closing issue", async () => {
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ body: body.replace("Closes #160", "Related to #160"), closingIssues: [] }, []));
    expect(result.errors.join(" ")).toContain("one unambiguous same-repository closing issue; found: missing");
  });

  test("rejects an extra live closing target", async () => {
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ body: `${body}\nThis fixes #161`, extraIssue: true }, []));
    expect(result.errors.join(" ")).toContain("found: ambiguous");
  });

  test("reports failed issue lookup as unverifiable and never as a pass", async () => {
    const result = await validateLivePullRequest(241, repository, token, apiUrl, fixtureFetcher({ issueStatus: 403 }, []));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("HTTP 403");
  });
});

describe("trusted workflow token boundary", () => {
  test("checks out the default branch and keeps live validation non-blocking", async () => {
    const workflow = await Bun.file(`${import.meta.dir}/../.github/workflows/pr-body-live.yml`).text();
    expect(workflow).toContain("workflow_run:");
    expect(workflow).toContain("workflows: [CI]");
    expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(workflow).toContain("continue-on-error: true");
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("issues: read");
    expect(workflow).toContain("pull-requests: read");
    expect(workflow).not.toMatch(/pull_request\.head\.(?:ref|sha)/);
  });

  test("does not expose a token to PR-head code in CI", async () => {
    const workflow = await Bun.file(`${import.meta.dir}/../.github/workflows/ci.yml`).text();
    const prBodyJob = workflow.slice(workflow.indexOf("  pr-body:"), workflow.indexOf("\n  test:"));
    expect(prBodyJob).not.toMatch(/GH_TOKEN|github\.token|secrets\.GITHUB_TOKEN/);
    expect(prBodyJob).toContain("run: bun scripts/check-pr-body.ts");
    expect(prBodyJob).toContain("uses: actions/checkout@v4");
    expect(prBodyJob).toContain("persist-credentials: false");
    expect(prBodyJob).toContain("pull_request");
    expect(prBodyJob).not.toContain("pull_request_target");
    const provenance = workflow.slice(workflow.indexOf("- name: Record test provenance"), workflow.indexOf("- name: Upload Bun test results"));
    expect(provenance).toContain("if: always() && github.event_name == 'push'");
    expect(workflow).toContain("path: test-results.xml");
    expect(workflow).toContain("path: test-provenance.json");
  });
});
