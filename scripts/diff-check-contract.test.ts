import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const ci = readFileSync(
  resolve(import.meta.dir, "../.github/workflows/ci.yml"),
  "utf8",
);

describe("CI-owned git diff --check evidence (#113)", () => {
  test("defines a separate diff-check job that runs git diff --check on the PR base/head diff", () => {
    expect(ci).toMatch(/^\s{2}diff-check:\s*$/m);
    const job = ci.split(/^\s{2}diff-check:\s*$/m)[1] ?? "";
    expect(job).toContain("git diff --check");
    expect(job).toContain("github.event.pull_request.base.sha");
    expect(job).toContain("github.event.pull_request.head.sha");
    expect(job).toContain("fetch-depth: 0");
  });

  test("leaves the existing test job alone", () => {
    expect(ci).toContain("- name: Test\n        run: bun test");
  });

  test("documents that review-gate consumes the diff-check result instead of running it locally", () => {
    const context = readFileSync(
      resolve(import.meta.dir, "../.agents/repo-context.md"),
      "utf8",
    );
    expect(context).toContain("`diff-check`");
    expect(context).toContain("git diff --check");
  });
});
