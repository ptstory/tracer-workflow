import { describe, expect, test } from "bun:test";

import { fetchPullRequestBody, fetchPullRequestFiles, isTestFile, validatePrBody } from "./check-pr-body";

type PullRequestEvent = {
  pull_request?: { number?: number; head?: { sha?: string } };
};

const sha = "a".repeat(40);
const valid = `Closes #160

## Summary

A diagram.

## Evidence

- Head SHA: ${sha}
- Verification: bun test (exit 0)

## Merge Danger

Door: two-way

## Docs

Updated the PR body contract.
`;

describe("PR body validation", () => {
  test("accepts a complete body for the current head", () => {
    expect(validatePrBody(valid, sha)).toEqual([]);
  });

  test("accepts alternative closing verbs and qualified issue references", () => {
    expect(validatePrBody(valid.replace("Closes #160", "Resolves ptstory/tracer-workflow#160"), sha)).toEqual([]);
    expect(validatePrBody(valid.replace("Closes #160", "Fixes #160"), sha)).toEqual([]);
  });

  test("rejects a missing closing reference", () => {
    expect(validatePrBody(valid.replace("Closes #160", "Related to #160"), sha)[0]).toBe("Expected: a Fixes/Closes/Resolves issue reference; found: none; action: add the governing issue reference");
  });

  test("rejects each missing section, not mentions in prose", () => {
    for (const section of ["Summary", "Evidence", "Merge Danger", "Docs"]) {
      expect(validatePrBody(valid.replace(`## ${section}`, `Note: ${section}`), sha).join("\n")).toContain(`Expected: a ## ${section} section; found: section missing; action: add the required ${section} section`);
    }
  });

  test("rejects a stale, malformed, or misplaced SHA", () => {
    expect(validatePrBody(valid, "b".repeat(40))[0]).toBe(`Expected: Evidence Head SHA ${"b".repeat(40)}; found: ${sha}; action: regenerate evidence for this head and update the PR body`);
    expect(validatePrBody(valid.replace(sha, "a".repeat(39)), sha)[0]).toBe(`Expected: Evidence Head SHA ${sha}; found: missing or malformed; action: regenerate evidence for this head and update the PR body`);
    expect(validatePrBody(valid.replace(`- Head SHA: ${sha}`, "No head SHA"), sha)[0]).toBe(`Expected: Evidence Head SHA ${sha}; found: missing or malformed; action: regenerate evidence for this head and update the PR body`);
  });

  test("reports expected, found, and action for each contract error", () => {
    const errors = validatePrBody("unstructured body", sha);
    expect(errors).toHaveLength(5);
    expect(errors.every((error) => error.startsWith("Expected: "))).toBe(true);
    expect(errors.every((error) => error.includes("; found: "))).toBe(true);
    expect(errors.every((error) => error.includes("; action: "))).toBe(true);
  });
});

describe("pull request event shape", () => {
  test("has only the PR number and head for live-body validation", () => {
    const event: PullRequestEvent = { pull_request: { number: 241, head: { sha } } };
    expect(event.pull_request?.number).toBe(241);
    expect(event.pull_request?.head?.sha).toBe(sha);
  });

  test("validates body against the event head SHA", () => {
    const bodyWithStaleSha = valid.replace(`- Head SHA: ${sha}`, `- Head SHA: ${"b".repeat(40)}`);
    expect(validatePrBody(bodyWithStaleSha, sha)[0]).toBe(`Expected: Evidence Head SHA ${sha}; found: ${"b".repeat(40)}; action: regenerate evidence for this head and update the PR body`);
  });
});

describe("live PR body retrieval", () => {
  test("fetches the edited body from GitHub with the provided token", async () => {
    let requestUrl = "";
    let requestHeaders: HeadersInit | undefined;
    const body = await fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async (input, init) => {
      requestUrl = String(input);
      requestHeaders = init?.headers;
      return new Response(JSON.stringify({ body: valid }), { status: 200 });
    });

    expect(requestUrl).toBe("https://api.github.test/repos/ptstory/tracer-workflow/pulls/241");
    expect(new Headers(requestHeaders).get("Authorization")).toBe("Bearer test-token");
    expect(new Headers(requestHeaders).get("Accept")).toBe("application/vnd.github+json");
    expect(new Headers(requestHeaders).get("X-GitHub-Api-Version")).toBe("2022-11-28");
    expect(body).toBe(valid);
    expect(validatePrBody(body ?? "", sha)).toEqual([]);
    expect(validatePrBody(valid.replace(`- Head SHA: ${sha}`, `- Head SHA: ${"b".repeat(40)}`), sha)[0])
      .toBe(`Expected: Evidence Head SHA ${sha}; found: ${"b".repeat(40)}; action: regenerate evidence for this head and update the PR body`);
  });

  test("reports non-success responses with expected, found, and action", async () => {
    await expect(fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async () =>
      new Response("not found", { status: 404 }),
    )).rejects.toThrow("Expected: HTTP 200 with the live PR body; found: HTTP 404; action:");
  });

  test("rejects malformed and invalid PR body responses", async () => {
    await expect(fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async () =>
      new Response("not json", { status: 200 }),
    )).rejects.toThrow("Expected: a valid GitHub PR response; found: response body is invalid JSON; action: verify the GitHub API response and retry");
    await expect(fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async () =>
      new Response(JSON.stringify({ body: 42 }), { status: 200 }),
    )).rejects.toThrow("Expected: a string or null PR body; found: body is missing or has an invalid type; action: verify the GitHub API response and retry");
    await expect(fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async () =>
      new Response(JSON.stringify({ number: 241 }), { status: 200 }),
    )).rejects.toThrow("Expected: a string or null PR body; found: body is missing or has an invalid type; action: verify the GitHub API response and retry");
  });

  test("reports request failures", async () => {
    await expect(fetchPullRequestBody(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async () => {
      throw new Error("network unavailable");
    })).rejects.toThrow("Expected: a successful GitHub API response; found: request failed; action:");
  });
});

describe("new test files in CI", () => {
  const added = (filename: string, status = "added") => ({ filename, status });
  const withLine = (line: string) => valid.replace("- Verification: bun test (exit 0)", `- Verification: bun test (exit 0)\n${line}`);
  const runLink = "https://github.com/ptstory/tracer-workflow/actions/runs/1";

  test("recognizes common test file names and ignores other files", () => {
    for (const path of ["scripts/foo.test.ts", "acceptance/flows/shared.test.ts", "e2e/a.spec.tsx", "src/x.test.mjs", "tests/test_parse.py", "pkg/parse_test.py", "cmd/run_test.go"]) {
      expect(isTestFile(path)).toBe(true);
    }
    for (const path of ["scripts/foo.ts", "docs/testing.md", "acceptance/flows/shared.ts", "test/fixtures/data.json", "contest.py"]) {
      expect(isTestFile(path)).toBe(false);
    }
  });

  test("requires the line to name every added, renamed, or copied test file", () => {
    const files = [added("scripts/foo.test.ts"), added("tests/test_bar.py", "renamed"), added("scripts/foo.ts")];
    const errors = validatePrBody(valid, sha, files);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe("Expected: Evidence line 'New test files in CI:' naming scripts/foo.test.ts, tests/test_bar.py; found: line missing; action: name each added test file and link the current-head CI run whose runner output shows it executed");
  });

  test("reports the test files the line leaves out", () => {
    const files = [added("scripts/foo.test.ts"), added("scripts/bar.test.ts", "copied")];
    expect(validatePrBody(withLine(`- New test files in CI: scripts/foo.test.ts ran in ${runLink}`), sha, files)).toEqual([
      "Expected: Evidence line 'New test files in CI:' naming scripts/foo.test.ts, scripts/bar.test.ts; found: scripts/bar.test.ts not named; action: name each added test file and link the current-head CI run whose runner output shows it executed",
    ]);
  });

  test("matches whole paths, not prefixes or suffixes", () => {
    const files = [added("scripts/foo.test.ts")];
    for (const line of [`scripts/foo.test.tsx ran in ${runLink}`, `xscripts/foo.test.ts ran in ${runLink}`, `lib/scripts/foo.test.ts ran in ${runLink}`]) {
      expect(validatePrBody(withLine(`- New test files in CI: ${line}`), sha, files)[0]).toContain("found: scripts/foo.test.ts not named");
    }
    for (const line of [`\`scripts/foo.test.ts\` ran in ${runLink}`, `scripts/foo.test.ts, ran in ${runLink}`, `(scripts/foo.test.ts) ${runLink}`, `scripts/foo.test.ts. ${runLink}`]) {
      expect(validatePrBody(withLine(`- New test files in CI: ${line}`), sha, files)).toEqual([]);
    }
  });

  test("requires a CI run link when test files are added", () => {
    const files = [added("scripts/foo.test.ts")];
    expect(validatePrBody(withLine("- New test files in CI: scripts/foo.test.ts passed locally"), sha, files)).toEqual([
      "Expected: a CI run link on the 'New test files in CI:' line; found: no https link; action: link the current-head CI run whose runner output shows each added test file executed",
    ]);
  });

  test("accepts a line that names every added test file with a run link", () => {
    const files = [added("scripts/foo.test.ts"), added("scripts/bar.test.ts", "renamed"), added("scripts/foo.ts")];
    expect(validatePrBody(withLine(`- New test files in CI: scripts/foo.test.ts and scripts/bar.test.ts ran in ${runLink}`), sha, files)).toEqual([]);
  });

  test("ignores modified and removed test files", () => {
    expect(validatePrBody(valid, sha, [added("scripts/foo.test.ts", "modified"), added("scripts/old.test.ts", "removed")])).toEqual([]);
  });

  test("passes without the line when no test file is added", () => {
    expect(validatePrBody(valid, sha, [added("scripts/foo.ts"), added("docs/a.md")])).toEqual([]);
    expect(validatePrBody(valid, sha, [])).toEqual([]);
  });
});

describe("real response line", () => {
  const withLine = (line: string) => valid.replace("- Verification: bun test (exit 0)", `- Verification: bun test (exit 0)\n${line}`);
  const message = (found: string) => `Expected: 'Real response:' set to a repo path or https link to one real captured response, or 'unverified: <reason>'; found: ${found}; action: link the real response this change was run against, or state why it is unverified`;

  test("is optional", () => {
    expect(validatePrBody(valid, sha, [])).toEqual([]);
  });

  test("accepts a repo path, a link, or unverified with a reason", () => {
    for (const value of [
      "tests/fixtures/real-export-2026-12-18.json (captured with gh api graphql, tokens scrubbed)",
      "https://github.com/example/repo/actions/runs/1 (real export run)",
      "unverified: no real export has been captured yet",
      "Unverified: the service needs a production account",
    ]) {
      expect(validatePrBody(withLine(`- Real response: ${value}`), sha, [])).toEqual([]);
    }
  });

  test("rejects an empty value, a bare unverified, or prose with no path or link", () => {
    expect(validatePrBody(withLine("- Real response:"), sha, [])).toEqual([message("empty value")]);
    expect(validatePrBody(withLine("- Real response: unverified"), sha, [])).toEqual([message("unverified")]);
    expect(validatePrBody(withLine("- Real response: unverified:   "), sha, [])).toEqual([message("unverified:")]);
    expect(validatePrBody(withLine("- Real response: tested against the synthetic fixture"), sha, [])).toEqual([message("tested against the synthetic fixture")]);
  });
});

describe("live PR file retrieval", () => {
  test("follows pagination until a short page", async () => {
    const urls: string[] = [];
    const page = (n: number, count: number) => Array.from({ length: count }, (_, i) => ({ filename: `f${n}-${i}.ts`, status: "added" }));
    const files = await fetchPullRequestFiles(241, "ptstory/tracer-workflow", "test-token", "https://api.github.test", async (input, init) => {
      urls.push(String(input));
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-token");
      const n = Number(new URL(String(input)).searchParams.get("page"));
      return new Response(JSON.stringify(page(n, n === 1 ? 100 : 3)), { status: 200 });
    });
    expect(urls).toEqual([
      "https://api.github.test/repos/ptstory/tracer-workflow/pulls/241/files?per_page=100&page=1",
      "https://api.github.test/repos/ptstory/tracer-workflow/pulls/241/files?per_page=100&page=2",
    ]);
    expect(files).toHaveLength(103);
    expect(files[102]).toEqual({ filename: "f2-2.ts", status: "added" });
  });

  test("reports non-success and malformed responses", async () => {
    await expect(fetchPullRequestFiles(241, "ptstory/tracer-workflow", "t", "https://api.github.test", async () =>
      new Response("no", { status: 403 }),
    )).rejects.toThrow("Expected: HTTP 200 with the PR file list; found: HTTP 403; action:");
    await expect(fetchPullRequestFiles(241, "ptstory/tracer-workflow", "t", "https://api.github.test", async () =>
      new Response(JSON.stringify({ message: "x" }), { status: 200 }),
    )).rejects.toThrow("Expected: a list of PR files with filename and status; found: invalid file list; action:");
    await expect(fetchPullRequestFiles(241, "ptstory/tracer-workflow", "t", "https://api.github.test", async () => {
      throw new Error("down");
    })).rejects.toThrow("Expected: a successful GitHub API response; found: request failed; action:");
  });
});
