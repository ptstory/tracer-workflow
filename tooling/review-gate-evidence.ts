import { spawnSync } from "node:child_process";

type CheckRun = {
  id?: number;
  head_sha?: string;
  name?: string;
  app?: { slug?: string };
  run_number?: number;
  run_attempt?: number | null;
  run_started_at?: string;
  started_at?: string;
  created_at?: string;
  details_url?: string;
  external_id?: string;
  check_suite?: { id?: number };
  status?: string;
  conclusion?: string | null;
  event?: string;
};

type CommitStatus = {
  state?: string;
  context?: string;
  sha?: string;
  created_at?: string;
};

type EvidenceState = "absent" | "pending" | "failed/cancelled" | "passed";

type EvidencePages = (endpoint: string) => Promise<unknown[]>;

export type TestReportProvenance = {
  repository: string;
  event: string;
  workflow: string;
  run_id: number;
  run_number: number;
  run_attempt: number;
  head_sha: string;
  base_sha: string;
  head_tree_sha: string;
  base_tree_sha: string;
  tested_sha: string;
  tested_tree_sha: string;
};

export type ReviewGateEvidence = {
  head_sha: string;
  state: EvidenceState;
  check_runs: CheckRun[];
  statuses: CommitStatus[];
};

export type TestReportSelection = {
  state: "valid" | "absent" | "invalid";
  check_run?: CheckRun;
  artifact_name: string;
  provenance?: TestReportProvenance;
  reason?: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("GitHub returned an invalid evidence page");
  }
  return value as Record<string, unknown>;
}

function collectCheckRuns(pages: unknown[]): CheckRun[] {
  return pages.flatMap((page) => {
    const checkRuns = asRecord(page).check_runs;
    if (!Array.isArray(checkRuns)) {
      throw new Error("GitHub returned a check-runs page without check_runs");
    }
    return checkRuns.map((checkRun) => asRecord(checkRun) as CheckRun);
  });
}

function collectStatuses(pages: unknown[]): CommitStatus[] {
  return pages.flatMap((page) => {
    if (!Array.isArray(page)) {
      throw new Error("GitHub returned an invalid commit-status page");
    }
    return page.map((status) => asRecord(status) as CommitStatus);
  });
}

function checkRunAssociation(checkRun: CheckRun): { runId: number; attempt: number; jobId: number } {
  const match = checkRun.details_url?.match(/\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/job\/(\d+)/);
  return { runId: Number(match?.[1] ?? 0), attempt: Number(match?.[2] ?? 0), jobId: Number(match?.[3] ?? 0) };
}

function selectLatestCheckRuns(checkRuns: CheckRun[]): CheckRun[] {
  const latestByCheck = new Map<string, CheckRun>();
  const sortedCheckRuns = [...checkRuns].sort((left, right) => {
    const leftRunStarted = left.run_started_at ?? left.started_at ?? left.created_at ?? "";
    const rightRunStarted = right.run_started_at ?? right.started_at ?? right.created_at ?? "";
    const leftAssociation = checkRunAssociation(left);
    const rightAssociation = checkRunAssociation(right);
    return (left.app?.slug ?? "").localeCompare(right.app?.slug ?? "")
      || (left.name ?? "").localeCompare(right.name ?? "")
      || (left.run_number ?? leftAssociation.runId) - (right.run_number ?? rightAssociation.runId)
      || (left.run_attempt ?? leftAssociation.attempt) - (right.run_attempt ?? rightAssociation.attempt)
      || leftRunStarted.localeCompare(rightRunStarted)
      || (left.id ?? 0) - (right.id ?? 0);
  });
  for (const checkRun of sortedCheckRuns) {
    latestByCheck.set(`${checkRun.app?.slug ?? ""}\u0000${checkRun.name ?? ""}`, checkRun);
  }
  return Array.from(latestByCheck.values());
}

function selectLatestStatuses(statuses: CommitStatus[]): CommitStatus[] {
  const latestByContext = new Map<string, CommitStatus>();
  const sortedStatuses = [...statuses].sort((left, right) =>
    (left.context ?? "").localeCompare(right.context ?? "")
    || (left.created_at ?? "").localeCompare(right.created_at ?? ""));
  for (const status of sortedStatuses) {
    latestByContext.set(status.context ?? "", status);
  }
  return Array.from(latestByContext.values());
}

function classifyEvidence(checkRuns: CheckRun[], statuses: CommitStatus[]): EvidenceState {
  if (checkRuns.length === 0 && statuses.length === 0) return "absent";
  if (checkRuns.some((checkRun) => checkRun.status !== "completed") || statuses.some((status) => status.state === "pending")) {
    return "pending";
  }
  if (checkRuns.some((checkRun) => checkRun.conclusion !== "success") || statuses.some((status) => status.state !== "success")) {
    return "failed/cancelled";
  }
  return "passed";
}

export async function acquireReviewGateEvidence(
  owner: string,
  repo: string,
  headSha: string,
  getPages: EvidencePages,
): Promise<ReviewGateEvidence> {
  const checkRunsPath = `/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`;
  const statusesPath = `/repos/${owner}/${repo}/commits/${headSha}/statuses?per_page=100`;
  const [checkRunPages, statusPages] = await Promise.all([getPages(checkRunsPath), getPages(statusesPath)]);
  const checkRuns = selectLatestCheckRuns(collectCheckRuns(checkRunPages).filter((checkRun) => checkRun.head_sha === headSha));
  const statuses = selectLatestStatuses(collectStatuses(statusPages).filter((status) => status.sha === undefined || status.sha === headSha));
  return {
    head_sha: headSha,
    state: classifyEvidence(checkRuns, statuses),
    check_runs: checkRuns,
    statuses,
  };
}

export type TestReportArtifact = {
  id: number;
  name: string;
  expired: boolean;
  workflow_run?: { id: number; head_sha: string };
};

export type AssociatedWorkflowRun = {
  id: number;
  run_number: number;
  run_attempt: number;
  head_sha: string;
  event: string;
  pull_requests?: Array<{ head: { sha: string }; base: { sha: string } }>;
  test_job_id?: number;
};

export type TestedCommit = {
  sha: string;
  tree: { sha: string };
  parents: Array<{ sha: string }>;
};

export function validateLatestTestReport(
  checkRuns: CheckRun[],
  artifacts: TestReportArtifact[],
  workflowRun: AssociatedWorkflowRun,
  provenance: TestReportProvenance | undefined,
  testedCommit: TestedCommit | undefined,
  headCommit: Pick<TestedCommit, "sha" | "tree"> | undefined,
  baseCommit: Pick<TestedCommit, "sha" | "tree"> | undefined,
  expected: { owner: string; repo: string; headSha: string },
): TestReportSelection {
  const latestTestCheck = selectLatestCheckRuns(checkRuns).find((checkRun) => checkRun.name === "test" && checkRun.app?.slug === "github-actions");
  if (!latestTestCheck) {
    return { state: "absent", artifact_name: "", reason: "No GitHub Actions test check exists for this head" };
  }
  const runIdMatch = latestTestCheck.details_url?.match(/\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/job\/(\d+)/);
  if (!runIdMatch || Number(runIdMatch[1]) !== workflowRun.id || Number(runIdMatch[3]) !== workflowRun.test_job_id
    || latestTestCheck.id !== workflowRun.test_job_id
    || (runIdMatch[2] !== undefined && Number(runIdMatch[2]) !== workflowRun.run_attempt)
    || (latestTestCheck.run_attempt != null && latestTestCheck.run_attempt !== workflowRun.run_attempt)) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: "", reason: "The latest test check is not associated with the supplied workflow run attempt" };
  }
  const artifactName = `bun-test-results-${workflowRun.id}-${workflowRun.run_attempt}`;
  const matchingArtifacts = artifacts.filter((artifact) => artifact.name === artifactName && artifact.workflow_run?.id === workflowRun.id);
  if (matchingArtifacts.length !== 1 || matchingArtifacts[0].expired) {
    return { state: "absent", check_run: latestTestCheck, artifact_name: artifactName, reason: "The latest test attempt has no unique, unexpired report artifact" };
  }
  const artifact = matchingArtifacts[0];
  if (artifact.workflow_run?.head_sha !== expected.headSha || latestTestCheck.head_sha !== expected.headSha
    || workflowRun.head_sha !== expected.headSha || workflowRun.pull_requests?.[0]?.head.sha !== expected.headSha) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, reason: "The selected check, run, or artifact belongs to a different PR head" };
  }
  if (workflowRun.event !== "pull_request" || workflowRun.pull_requests?.length !== 1) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, reason: "The workflow run is not associated with exactly one pull request" };
  }
  const pullRequest = workflowRun.pull_requests[0];
  const expectedRepository = `${expected.owner}/${expected.repo}`;
  if (!provenance || !testedCommit || !headCommit || !baseCommit) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, reason: "The report provenance or commit metadata is unavailable" };
  }
  if (provenance.repository !== expectedRepository || provenance.event !== workflowRun.event || provenance.workflow !== "CI"
    || provenance.run_id !== workflowRun.id || provenance.run_number !== workflowRun.run_number
    || provenance.run_attempt !== workflowRun.run_attempt || provenance.head_sha !== expected.headSha
    || provenance.base_sha !== pullRequest.base.sha || provenance.tested_sha !== testedCommit.sha
    || provenance.tested_tree_sha !== testedCommit.tree.sha || provenance.head_tree_sha !== headCommit.tree.sha
    || provenance.base_tree_sha !== baseCommit.tree.sha
    || headCommit.sha !== expected.headSha || baseCommit.sha !== pullRequest.base.sha
    || !/^[0-9a-f]{40}$/.test(provenance.tested_tree_sha)) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, provenance, reason: "The report provenance does not match the selected check, workflow run, PR, or commit trees" };
  }
  const parentShas = testedCommit.parents.map((parent) => parent.sha);
  if (parentShas.length !== 2 || parentShas[0] !== baseCommit.sha || parentShas[1] !== headCommit.sha) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, provenance, reason: "The checked-out commit is not the PR merge tree for the recorded base and head" };
  }
  return { state: "valid", check_run: latestTestCheck, artifact_name: artifactName, provenance };
}


function getPagesWithGh(endpoint: string): Promise<unknown[]> {
  const result = spawnSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `gh api exited with status ${result.status}`);
  }
  const pages: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(pages)) throw new Error("gh api --slurp returned a non-array response");
  return Promise.resolve(pages);
}

async function main(args: string[]): Promise<void> {
  const [owner, repo, headSha, ...extra] = args;
  if (!owner || !repo || !headSha || extra.length > 0 || !/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error("Usage: bun tooling/review-gate-evidence.ts <owner> <repo> <40-character-head-sha>");
  }
  const evidence = await acquireReviewGateEvidence(owner, repo, headSha, getPagesWithGh);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
