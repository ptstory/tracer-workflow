import { describe, expect, test } from "bun:test";
import { acquireReviewGateEvidence, validateLatestTestReport } from "./review-gate-evidence";

const reviewedHeadSha = "68109ff6d980ff035beee9b40a4e9058ec01d41d";
const otherHeadSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const repoOwner = "ptstory";
const corbyRepository = "corby-server-scraper";

function makePageSource(checkRuns: unknown[], statuses: unknown[] = []) {
  const requests: string[] = [];
  const getPages = async (endpoint: string): Promise<unknown[]> => {
    requests.push(endpoint);
    if (endpoint.includes("/check-runs?")) return [{ check_runs: checkRuns }];
    if (endpoint.includes("/statuses?")) return [statuses];
    throw new Error(`Unexpected evidence endpoint: ${endpoint}`);
  };
  return { getPages, requests };
}

const expectedTestReport = {
  owner: repoOwner,
  repo: "tracer-workflow",
  headSha: reviewedHeadSha,
};

const latestTestCheck = {
  id: 22,
  name: "test",
  app: { slug: "github-actions" },
  run_number: 4,
  run_attempt: 2,
  details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9002/job/22",
  head_sha: reviewedHeadSha,
};

const testReportRun = {
  id: 9002,
  run_number: 4,
  run_attempt: 2,
  test_job_id: 22,
  head_sha: reviewedHeadSha,
  event: "pull_request",
  pull_requests: [{ head: { sha: reviewedHeadSha }, base: { sha: otherHeadSha } }],
};

const testReportProvenance = {
  repository: "ptstory/tracer-workflow",
  event: "pull_request",
  workflow: "CI",
  run_id: 9002,
  run_number: 4,
  run_attempt: 2,
  head_sha: reviewedHeadSha,
  base_sha: otherHeadSha,
  head_tree_sha: "1111111111111111111111111111111111111111",
  base_tree_sha: "dddddddddddddddddddddddddddddddddddddddd",
  tested_sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  tested_tree_sha: "ffffffffffffffffffffffffffffffffffffffff",
};

const testReportCommit = {
  sha: testReportProvenance.tested_sha,
  tree: { sha: testReportProvenance.tested_tree_sha },
  parents: [{ sha: otherHeadSha }, { sha: reviewedHeadSha }],
};

const testReportHeadCommit = {
  sha: reviewedHeadSha,
  tree: { sha: "1111111111111111111111111111111111111111" },
};

const testReportBaseCommit = {
  sha: otherHeadSha,
  tree: { sha: testReportProvenance.base_tree_sha },
};

function reportArtifacts(runId: number, attempt: number, headSha = reviewedHeadSha) {
  return [{
    id: runId,
    name: `bun-test-results-${runId}-${attempt}`,
    expired: false,
    workflow_run: { id: runId, head_sha: headSha },
  }];
}

describe("Review Gate runner report validation", () => {
  test("accepts only the latest test check's matching run attempt and tested merge tree", () => {
    const result = validateLatestTestReport(
      [
        { ...latestTestCheck, id: 21, run_attempt: 1, details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9001/job/21", run_number: 3 },
        latestTestCheck,
      ],
      [...reportArtifacts(9001, 1), ...reportArtifacts(9002, 2)],
      testReportRun,
      testReportProvenance,
      testReportCommit,
      testReportHeadCommit,
      testReportBaseCommit,
      expectedTestReport,
    );

    expect(result.state).toBe("valid");
    expect(result.artifact_name).toBe("bun-test-results-9002-2");
  });

  test("does not fall back to a superseded green report when latest attempt is absent", () => {
    const result = validateLatestTestReport(
      [latestTestCheck],
      reportArtifacts(9001, 1),
      { ...testReportRun, head_sha: reviewedHeadSha, pull_requests: [{ head: { sha: reviewedHeadSha }, base: { sha: otherHeadSha } }] },
      testReportProvenance,
      testReportCommit,
      testReportHeadCommit,
      testReportBaseCommit,
      expectedTestReport,
    );

    expect(result.state).toBe("absent");
    expect(result.artifact_name).toBe("bun-test-results-9002-2");
  });

  test("rejects mismatched head and tested-tree provenance", () => {
    const wrongProvenance = { ...testReportProvenance, tested_tree_sha: "2222222222222222222222222222222222222222" };
    const wrongArtifact = reportArtifacts(9002, 2, otherHeadSha);
    const headMismatch = validateLatestTestReport(
      [latestTestCheck], wrongArtifact, { ...testReportRun, head_sha: reviewedHeadSha, pull_requests: [{ head: { sha: reviewedHeadSha }, base: { sha: otherHeadSha } }] }, testReportProvenance, testReportCommit,
      testReportHeadCommit, testReportBaseCommit, expectedTestReport,
    );
    const treeMismatch = validateLatestTestReport(
      [latestTestCheck], reportArtifacts(9002, 2), { ...testReportRun, head_sha: reviewedHeadSha, pull_requests: [{ head: { sha: reviewedHeadSha }, base: { sha: otherHeadSha } }] }, wrongProvenance, testReportCommit,
      testReportHeadCommit, testReportBaseCommit, expectedTestReport,
    );

    expect(headMismatch.state).toBe("invalid");
    expect(treeMismatch.state).toBe("invalid");
  });

  test("selects the latest attempt and refuses missing commit provenance", () => {
    const checkFromAttemptThree = { ...latestTestCheck, run_attempt: 3, details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9002/attempts/3/job/22" };
    const attemptMismatch = validateLatestTestReport(
      [latestTestCheck, checkFromAttemptThree], reportArtifacts(9002, 2), testReportRun, testReportProvenance,
      testReportCommit, testReportHeadCommit, testReportBaseCommit, expectedTestReport,
    );
    const missingProvenance = validateLatestTestReport(
      [latestTestCheck], reportArtifacts(9002, 2), { ...testReportRun, head_sha: reviewedHeadSha, pull_requests: [{ head: { sha: reviewedHeadSha }, base: { sha: otherHeadSha } }] }, undefined, testReportCommit,
      testReportHeadCommit, testReportBaseCommit, expectedTestReport,
    );

    expect(attemptMismatch.state).toBe("invalid");
    expect(attemptMismatch.reason).toContain("run attempt");
    expect(missingProvenance.state).toBe("invalid");
  });
});

describe("Review Gate exact-head evidence acquisition", () => {
  test("discovers the failed Corby push-only run on the reviewed SHA", async () => {
    const { getPages, requests } = makePageSource([
      {
        id: 16,
        name: "inkode.yml",
        head_sha: reviewedHeadSha,
        event: "push",
        status: "completed",
        conclusion: "failure",
      },
    ]);

    const evidence = await acquireReviewGateEvidence(repoOwner, corbyRepository, reviewedHeadSha, getPages);

    expect(requests).toEqual([
      `/repos/${repoOwner}/${corbyRepository}/commits/${reviewedHeadSha}/check-runs?per_page=100`,
      `/repos/${repoOwner}/${corbyRepository}/commits/${reviewedHeadSha}/statuses?per_page=100`,
    ]);
    expect(evidence.head_sha).toBe(reviewedHeadSha);
    expect(evidence.check_runs.map((checkRun) => checkRun.event)).toEqual(["push"]);
    expect(evidence.state).toBe("failed/cancelled");
    expect(evidence.state).not.toBe("absent");
  });

  test("uses the latest same-name check attempt on the reviewed SHA", async () => {
    const { getPages } = makePageSource([
      {
        id: 10,
        name: "test",
        app: { slug: "github-actions" },
        run_number: 4,
        run_attempt: 1,
        run_started_at: "2026-11-01T00:00:00Z",
        head_sha: reviewedHeadSha,
        event: "push",
        status: "completed",
        conclusion: "failure",
      },
      {
        id: 11,
        name: "test",
        app: { slug: "github-actions" },
        run_number: 4,
        run_attempt: 2,
        run_started_at: "2026-11-01T00:00:00Z",
        head_sha: reviewedHeadSha,
        event: "push",
        status: "completed",
        conclusion: "success",
      },
    ], [
      { context: "ci", state: "failure", sha: reviewedHeadSha, created_at: "2026-11-01T00:00:00Z" },
      { context: "ci", state: "success", sha: reviewedHeadSha, created_at: "2026-11-01T00:01:00Z" },
    ]);

    const evidence = await acquireReviewGateEvidence(repoOwner, "tracer-workflow", reviewedHeadSha, getPages);

    expect(evidence.check_runs.map((checkRun) => checkRun.id)).toEqual([11]);
    expect(evidence.statuses.map((status) => status.state)).toEqual(["success"]);
    expect(evidence.state).toBe("passed");
  });

  test("keeps same-name check runs from distinct apps separate", async () => {
    const { getPages } = makePageSource([
      {
        id: 12,
        name: "build",
        app: { slug: "first-app" },
        head_sha: reviewedHeadSha,
        status: "completed",
        conclusion: "success",
      },
      {
        id: 13,
        name: "build",
        app: { slug: "second-app" },
        head_sha: reviewedHeadSha,
        status: "completed",
        conclusion: "success",
      },
    ]);

    const evidence = await acquireReviewGateEvidence(repoOwner, "tracer-workflow", reviewedHeadSha, getPages);

    expect(evidence.check_runs.map((checkRun) => checkRun.id)).toEqual([12, 13]);
    expect(evidence.state).toBe("passed");
  });

  test("ignores check runs returned for another SHA", async () => {
    const { getPages } = makePageSource([
      { head_sha: otherHeadSha, event: "push", status: "completed", conclusion: "failure" },
    ]);

    const evidence = await acquireReviewGateEvidence(repoOwner, "tracer-workflow", reviewedHeadSha, getPages);

    expect(evidence.check_runs).toEqual([]);
    expect(evidence.state).toBe("absent");
  });

  test("continues to include pull-request-triggered runs", async () => {
    const { getPages } = makePageSource([
      { head_sha: reviewedHeadSha, event: "pull_request", status: "completed", conclusion: "success" },
    ]);

    const evidence = await acquireReviewGateEvidence(repoOwner, "tracer-workflow", reviewedHeadSha, getPages);

    expect(evidence.check_runs).toHaveLength(1);
    expect(evidence.state).toBe("passed");
  });

  test.each([
    ["pending", { head_sha: reviewedHeadSha, status: "in_progress", conclusion: null }, "pending"],
    ["successful", { head_sha: reviewedHeadSha, status: "completed", conclusion: "success" }, "passed"],
  ] as const)("classifies exact-head %s check evidence", async (_label, checkRun, expected) => {
    const { getPages } = makePageSource([checkRun]);

    const evidence = await acquireReviewGateEvidence(repoOwner, "tracer-workflow", reviewedHeadSha, getPages);

    expect(evidence.state).toBe(expected);
  });
});
