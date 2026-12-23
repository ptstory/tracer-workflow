import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordTestProvenance } from "./record-test-provenance";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
    },
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function commitFile(cwd: string, name: string, content: string, message: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

// A PR opened against eventBase, while the base branch has since moved to newerBase.
// GitHub's synthetic merge ref merges the head into the newer base, as observed on PR 320.
function divergedMergeFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "provenance-"));
  git(cwd, ["init", "-q", "-b", "main"]);
  const eventBase = commitFile(cwd, "base.txt", "one\n", "event base");
  git(cwd, ["checkout", "-q", "-b", "feature"]);
  const head = commitFile(cwd, "feature.txt", "feature\n", "PR head");
  git(cwd, ["checkout", "-q", "main"]);
  const newerBase = commitFile(cwd, "later.txt", "later\n", "newer base");
  git(cwd, ["checkout", "-q", "--detach", newerBase]);
  git(cwd, ["merge", "-q", "--no-ff", "-m", "synthetic merge ref", head]);
  const merge = git(cwd, ["rev-parse", "HEAD"]);
  return { cwd, eventBase, head, newerBase, merge };
}

function runGitIn(cwd: string) {
  return (args: string[]) => git(cwd, args);
}

const runEnv = {
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_REPOSITORY: "ptstory/tracer-workflow",
  GITHUB_WORKFLOW: "CI",
  GITHUB_RUN_ID: "9002",
  GITHUB_RUN_NUMBER: "4",
  GITHUB_RUN_ATTEMPT: "2",
};

describe("CI test provenance recording", () => {
  test("records the merge commit's actual first parent as the tested base, separate from the event base", async () => {
    const fixture = divergedMergeFixture();

    const provenance = await recordTestProvenance(
      { ...runEnv, PR_HEAD_SHA: fixture.head, PR_BASE_SHA: fixture.eventBase },
      { git: runGitIn(fixture.cwd), listJobs: async () => [{ id: 22, name: "test" }, { id: 23, name: "typecheck" }] },
    );

    expect(provenance.errors).toEqual([]);
    expect(provenance.checkout_model).toBe("merge-ref");
    expect(provenance.event_base_sha).toBe(fixture.eventBase);
    expect(provenance.tested_sha).toBe(fixture.merge);
    expect(provenance.tested_parent_shas).toEqual([fixture.newerBase, fixture.head]);
    expect(provenance.tested_base_sha).toBe(fixture.newerBase);
    expect(provenance.tested_base_tree_sha).toBe(git(fixture.cwd, ["rev-parse", `${fixture.newerBase}^{tree}`]));
    expect(provenance.head_tree_sha).toBe(git(fixture.cwd, ["rev-parse", `${fixture.head}^{tree}`]));
    expect(provenance.tested_base_sha).not.toBe(provenance.event_base_sha);
    expect(provenance.test_job_id).toBe(22);
    expect(provenance.run_attempt).toBe(2);
  });

  test("reads the merge parents in a depth-1 checkout like actions/checkout makes, as on PR 320 run 50237395708", async () => {
    const fixture = divergedMergeFixture();
    git(fixture.cwd, ["branch", "-f", "pull-merge", fixture.merge]);
    const clone = mkdtempSync(join(tmpdir(), "provenance-shallow-"));
    git(clone, ["clone", "-q", "--depth=1", "--no-tags", "--branch", "pull-merge", `file://${fixture.cwd}`, "."]);
    expect(git(clone, ["rev-parse", "--is-shallow-repository"])).toBe("true");

    const provenance = await recordTestProvenance(
      { ...runEnv, PR_HEAD_SHA: fixture.head, PR_BASE_SHA: fixture.eventBase },
      { git: runGitIn(clone), listJobs: async () => [{ id: 22, name: "test" }] },
    );

    expect(provenance.errors).toEqual([]);
    expect(provenance.checkout_model).toBe("merge-ref");
    expect(provenance.tested_parent_shas).toEqual([fixture.newerBase, fixture.head]);
    expect(provenance.tested_base_sha).toBe(fixture.newerBase);
    expect(provenance.tested_base_tree_sha).toBe(git(fixture.cwd, ["rev-parse", `${fixture.newerBase}^{tree}`]));
    expect(provenance.head_tree_sha).toBe(git(fixture.cwd, ["rev-parse", `${fixture.head}^{tree}`]));
  });

  test("records a head checkout with no tested base", async () => {
    const fixture = divergedMergeFixture();
    git(fixture.cwd, ["checkout", "-q", "--detach", fixture.head]);

    const provenance = await recordTestProvenance(
      { ...runEnv, PR_HEAD_SHA: fixture.head, PR_BASE_SHA: fixture.eventBase },
      { git: runGitIn(fixture.cwd), listJobs: async () => [{ id: 22, name: "test" }] },
    );

    expect(provenance.errors).toEqual([]);
    expect(provenance.checkout_model).toBe("head");
    expect(provenance.tested_base_sha).toBeNull();
  });

  test("records errors instead of throwing, so the test step's outcome is never changed", async () => {
    const fixture = divergedMergeFixture();

    const provenance = await recordTestProvenance(
      { ...runEnv, PR_HEAD_SHA: fixture.eventBase, PR_BASE_SHA: fixture.eventBase },
      { git: runGitIn(fixture.cwd), listJobs: async () => { throw new Error("jobs API unavailable"); } },
    );

    expect(provenance.test_job_id).toBeNull();
    expect(provenance.errors.join("\n")).toContain("jobs API unavailable");
    expect(provenance.errors.join("\n")).toContain("neither the PR head nor a merge commit of it");
  });
});

describe("CI test job ordering", () => {
  test("validates live PR linkage with least-privilege read access on mutable events", async () => {
    const workflow = await Bun.file(join(import.meta.dir, "..", ".github", "workflows", "ci.yml")).text();
    const job = workflow.slice(workflow.indexOf("\n  pr-body:\n"), workflow.indexOf("\n  test:\n"));
    expect(workflow).toContain("ready_for_review");
    expect(workflow).toContain("converted_to_draft");
    expect(workflow).toContain("pull_request_review:");
    expect(workflow).toContain("workflow_run:");
    expect(workflow).toContain("pull-requests: read");
    expect(workflow).toContain("issues: read");
    expect(job).toContain("bun scripts/check-pr-body-live.ts");
    expect(job).not.toContain("secrets.TRACER_MERGE_TOKEN");
    expect(job).not.toContain("pull_request_target");
  });
  test("runs the suite once, before provenance, and publishes even when tests fail", async () => {
    const workflow = await Bun.file(join(import.meta.dir, "..", ".github", "workflows", "ci.yml")).text();
    const testJob = workflow.slice(workflow.indexOf("\n  test:\n"), workflow.indexOf("\n  typecheck:\n"));
    const testStep = testJob.indexOf("- name: Test\n");
    const provenanceStep = testJob.indexOf("- name: Record test provenance\n");
    const uploadStep = testJob.indexOf("- name: Upload Bun test results\n");

    expect(testJob.match(/bun test/g)).toHaveLength(1);
    expect(testStep).toBeGreaterThan(-1);
    expect(provenanceStep).toBeGreaterThan(testStep);
    expect(uploadStep).toBeGreaterThan(provenanceStep);
    expect(testJob.slice(provenanceStep, uploadStep)).toContain("if: always()");
    expect(testJob.slice(uploadStep)).toContain("if: always()");
    expect(testJob.slice(provenanceStep, uploadStep)).not.toContain("exit 1");
  });
});
