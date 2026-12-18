// Records which commit the CI test job actually tested, for Review Gate's runner-report check.
// It runs after the Test step and never fails the job: problems go into `errors`, and the
// evidence tool treats any recorded error as an invalid report.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { TestReportProvenance } from "../tooling/review-gate-evidence";

export type ProvenanceEnv = Partial<Record<
  | "GITHUB_EVENT_NAME"
  | "GITHUB_REPOSITORY"
  | "GITHUB_WORKFLOW"
  | "GITHUB_RUN_ID"
  | "GITHUB_RUN_NUMBER"
  | "GITHUB_RUN_ATTEMPT"
  | "PR_HEAD_SHA"
  | "PR_BASE_SHA",
  string
>>;

export type ProvenanceDeps = {
  git: (args: string[]) => string;
  listJobs: () => Promise<Array<{ id?: number; name?: string }>>;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message.trim() : String(error);
}

export async function recordTestProvenance(env: ProvenanceEnv, deps: ProvenanceDeps): Promise<TestReportProvenance> {
  const errors: string[] = [];
  const tryGit = (args: string[]): string | null => {
    try {
      return deps.git(args);
    } catch (error) {
      errors.push(`git ${args.join(" ")} failed: ${message(error)}`);
      return null;
    }
  };
  // The checkout is shallow, so a parent's tree is only readable after fetching that commit.
  const treeOf = (sha: string): string | null => {
    try {
      return deps.git(["rev-parse", `${sha}^{tree}`]);
    } catch {
      if (tryGit(["fetch", "--no-tags", "--depth=1", "origin", sha]) === null) return null;
      return tryGit(["rev-parse", `${sha}^{tree}`]);
    }
  };

  const testedSha = tryGit(["rev-parse", "HEAD"]) ?? "";
  const testedTreeSha = tryGit(["rev-parse", "HEAD^{tree}"]) ?? "";
  // Read parents from the commit object itself: in a depth-1 checkout, rev-list and
  // rev-parse HEAD^n see the shallow graft and report no parents.
  const commitObject = tryGit(["cat-file", "-p", "HEAD"]) ?? "";
  const headerEnd = commitObject.indexOf("\n\n");
  const testedParentShas = (headerEnd === -1 ? commitObject : commitObject.slice(0, headerEnd))
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice("parent ".length).trim());
  const headSha = env.PR_HEAD_SHA || testedSha;

  let checkoutModel: TestReportProvenance["checkout_model"] = "head";
  let testedBaseSha: string | null = null;
  let testedBaseTreeSha: string | null = null;
  if (testedSha !== headSha) {
    if (testedParentShas.length === 2 && testedParentShas[1] === headSha) {
      checkoutModel = "merge-ref";
      testedBaseSha = testedParentShas[0];
      testedBaseTreeSha = treeOf(testedBaseSha);
    } else {
      errors.push(`The checked-out commit ${testedSha} is neither the PR head nor a merge commit of it`);
    }
  }
  const headTreeSha = testedSha === headSha ? testedTreeSha : treeOf(headSha);

  let testJobId: number | null = null;
  try {
    const testJobs = (await deps.listJobs()).filter((job) => job.name === "test");
    if (testJobs.length === 1 && typeof testJobs[0].id === "number") {
      testJobId = testJobs[0].id;
    } else {
      errors.push(`Expected one job named "test" in this run attempt, found ${testJobs.length}`);
    }
  } catch (error) {
    errors.push(`Listing this run attempt's jobs failed: ${message(error)}`);
  }

  return {
    schema: 2,
    repository: env.GITHUB_REPOSITORY ?? "",
    event: env.GITHUB_EVENT_NAME ?? "",
    workflow: env.GITHUB_WORKFLOW ?? "",
    run_id: Number(env.GITHUB_RUN_ID ?? 0),
    run_number: Number(env.GITHUB_RUN_NUMBER ?? 0),
    run_attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 0),
    test_job_id: testJobId,
    checkout_model: checkoutModel,
    head_sha: headSha,
    head_tree_sha: headTreeSha,
    event_base_sha: env.PR_BASE_SHA || null,
    tested_sha: testedSha,
    tested_tree_sha: testedTreeSha,
    tested_parent_shas: testedParentShas,
    tested_base_sha: testedBaseSha,
    tested_base_tree_sha: testedBaseTreeSha,
    errors,
  };
}

function gitWithSpawn(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git exited with status ${result.status}`);
  return result.stdout.trim();
}

function listJobsWithGh(env: ProvenanceEnv) {
  return async () => {
    const endpoint = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
    const result = spawnSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || `gh api exited with status ${result.status}`);
    const pages = JSON.parse(result.stdout) as Array<{ jobs?: Array<{ id?: number; name?: string }> }>;
    return pages.flatMap((page) => page.jobs ?? []);
  };
}

if (import.meta.main) {
  const outputPath = process.argv[2] ?? "test-provenance.json";
  const env = process.env as ProvenanceEnv;
  let provenance: unknown;
  try {
    provenance = await recordTestProvenance(env, { git: gitWithSpawn, listJobs: listJobsWithGh(env) });
  } catch (error) {
    provenance = { schema: 2, errors: [`Recording provenance failed: ${message(error)}`] };
  }
  writeFileSync(outputPath, `${JSON.stringify(provenance, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(provenance)}\n`);
}
