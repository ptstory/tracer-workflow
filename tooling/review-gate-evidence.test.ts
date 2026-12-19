import { describe, expect, test } from "bun:test";
import {
  acquireLatestTestReport,
  acquireReviewGateEvidence,
  parseJUnitTestCases,
  validateLatestTestReport,
  type TestReportProvenance,
  type TestReportValidationInput,
} from "./review-gate-evidence";

const reviewedHeadSha = "68109ff6d980ff035beee9b40a4e9058ec01d41d";
const otherHeadSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const newerBaseSha = "cccccccccccccccccccccccccccccccccccccccc";
const mergeSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const headTreeSha = "1111111111111111111111111111111111111111";
const eventBaseTreeSha = "dddddddddddddddddddddddddddddddddddddddd";
const newerBaseTreeSha = "3333333333333333333333333333333333333333";
const mergeTreeSha = "ffffffffffffffffffffffffffffffffffffffff";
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

// Real check-runs API shape: no run_number or run_attempt fields; the run and job IDs live in details_url.
const latestTestCheck = {
  id: 22,
  name: "test",
  app: { slug: "github-actions" },
  details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9002/job/22",
  head_sha: reviewedHeadSha,
  status: "completed",
  conclusion: "success",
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

// The observed divergence on PR 320: the event payload names one base, while the
// merge commit GitHub actually tested has a newer base-branch commit as its first parent.
const testReportProvenance: TestReportProvenance = {
  schema: 2,
  repository: "ptstory/tracer-workflow",
  event: "pull_request",
  workflow: "CI",
  run_id: 9002,
  run_number: 4,
  run_attempt: 2,
  test_job_id: 22,
  checkout_model: "merge-ref",
  head_sha: reviewedHeadSha,
  head_tree_sha: headTreeSha,
  event_base_sha: otherHeadSha,
  tested_sha: mergeSha,
  tested_tree_sha: mergeTreeSha,
  tested_parent_shas: [newerBaseSha, reviewedHeadSha],
  tested_base_sha: newerBaseSha,
  tested_base_tree_sha: newerBaseTreeSha,
  errors: [],
};

const testReportCommit = {
  sha: mergeSha,
  tree: { sha: mergeTreeSha },
  parents: [{ sha: newerBaseSha }, { sha: reviewedHeadSha }],
};

const testReportHeadCommit = {
  sha: reviewedHeadSha,
  tree: { sha: headTreeSha },
};

const testedBaseCommit = {
  sha: newerBaseSha,
  tree: { sha: newerBaseTreeSha },
};

function reportArtifacts(runId: number, attempt: number, headSha = reviewedHeadSha) {
  return [{
    id: runId,
    name: `bun-test-results-${runId}-${attempt}`,
    expired: false,
    workflow_run: { id: runId, head_sha: headSha },
  }];
}

function validationInput(overrides: Partial<TestReportValidationInput> = {}): TestReportValidationInput {
  return {
    checkRuns: [latestTestCheck],
    artifacts: reportArtifacts(9002, 2),
    workflowRun: testReportRun,
    provenance: testReportProvenance,
    testedCommit: testReportCommit,
    headCommit: testReportHeadCommit,
    testedBaseCommit,
    baseComparisonStatus: "ahead",
    expected: expectedTestReport,
    ...overrides,
  };
}

describe("Review Gate runner report validation", () => {
  test("accepts only the latest test check's matching run attempt and tested merge tree", () => {
    const result = validateLatestTestReport(validationInput({
      checkRuns: [
        { ...latestTestCheck, id: 21, details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9001/job/21" },
        latestTestCheck,
      ],
      artifacts: [...reportArtifacts(9001, 1), ...reportArtifacts(9002, 2)],
    }));

    expect(result.state).toBe("valid");
    expect(result.artifact_name).toBe("bun-test-results-9002-2");
  });

  test("does not fall back to a superseded green report when latest attempt is absent", () => {
    const result = validateLatestTestReport(validationInput({ artifacts: reportArtifacts(9001, 1) }));

    expect(result.state).toBe("absent");
    expect(result.artifact_name).toBe("bun-test-results-9002-2");
  });

  test("rejects mismatched head and tested-tree provenance", () => {
    const headMismatch = validateLatestTestReport(validationInput({ artifacts: reportArtifacts(9002, 2, otherHeadSha) }));
    const treeMismatch = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, tested_tree_sha: "2222222222222222222222222222222222222222" },
    }));

    expect(headMismatch.state).toBe("invalid");
    expect(treeMismatch.state).toBe("invalid");
  });

  test("selects the latest attempt and refuses missing commit provenance", () => {
    const checkFromAttemptThree = { ...latestTestCheck, details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9002/attempts/3/job/22" };
    const attemptMismatch = validateLatestTestReport(validationInput({ checkRuns: [latestTestCheck, checkFromAttemptThree] }));
    const missingProvenance = validateLatestTestReport(validationInput({ provenance: undefined }));

    expect(attemptMismatch.state).toBe("invalid");
    expect(attemptMismatch.reason).toContain("run attempt");
    expect(missingProvenance.state).toBe("invalid");
  });

  test("accepts a merge tree whose tested base is newer than the event base, as observed on PR 320", () => {
    const result = validateLatestTestReport(validationInput());

    expect(result.state).toBe("valid");
    expect(result.provenance?.event_base_sha).toBe(otherHeadSha);
    expect(result.provenance?.tested_base_sha).toBe(newerBaseSha);
  });

  test("rejects a tested base that GitHub does not show descending from the event base", () => {
    const diverged = validateLatestTestReport(validationInput({ baseComparisonStatus: "diverged" }));
    const behind = validateLatestTestReport(validationInput({ baseComparisonStatus: "behind" }));

    expect(diverged.state).toBe("invalid");
    expect(diverged.reason).toContain("does not descend from the event base");
    expect(behind.state).toBe("invalid");
  });

  test("rejects a recorded tested base that differs from the merge commit's first parent on GitHub", () => {
    const wrongRecordedBase = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, tested_base_sha: otherHeadSha, tested_parent_shas: [otherHeadSha, reviewedHeadSha] },
    }));
    const wrongBaseTree = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, tested_base_tree_sha: eventBaseTreeSha },
    }));
    const headNotSecondParent = validateLatestTestReport(validationInput({
      testedCommit: { ...testReportCommit, parents: [{ sha: newerBaseSha }, { sha: otherHeadSha }] },
    }));

    expect(wrongRecordedBase.state).toBe("invalid");
    expect(wrongBaseTree.state).toBe("invalid");
    expect(headNotSecondParent.state).toBe("invalid");
  });

  test("rejects an event base that differs from the workflow run's pull request base", () => {
    const result = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, event_base_sha: newerBaseSha },
    }));

    expect(result.state).toBe("invalid");
  });

  test("rejects a report whose provenance step recorded errors or an unassociated test job", () => {
    const withErrors = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, errors: ["could not fetch base"] },
    }));
    const noJob = validateLatestTestReport(validationInput({
      provenance: { ...testReportProvenance, test_job_id: null },
    }));

    expect(withErrors.state).toBe("invalid");
    expect(withErrors.reason).toContain("could not fetch base");
    expect(noJob.state).toBe("invalid");
  });

  test("rejects a pre-fix report that has no recorded tested base", () => {
    const legacy = { ...testReportProvenance } as Record<string, unknown>;
    delete legacy.schema;
    delete legacy.tested_base_sha;
    const result = validateLatestTestReport(validationInput({ provenance: legacy as unknown as TestReportProvenance }));

    expect(result.state).toBe("invalid");
  });
});

const failingJUnit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" assertions="3" failures="1" skipped="1" time="0.01">
  <testsuite name="tooling/example.test.ts" file="tooling/example.test.ts" tests="3" assertions="3" failures="1" skipped="1" time="0.01" hostname="runner">
    <testsuite name="Example group" file="tooling/example.test.ts" line="3" tests="3" assertions="3" failures="1" skipped="1" time="0.01" hostname="runner">
      <testcase name="passes &amp; reports" classname="Example group" time="0.001" file="tooling/example.test.ts" line="4" assertions="1" />
      <testcase name="fails on purpose" classname="Example group" time="0.001" file="tooling/example.test.ts" line="5" assertions="1">
        <failure type="AssertionError" />
      </testcase>
      <testcase name="is skipped" classname="Example group" time="0" file="tooling/example.test.ts" line="6" assertions="0">
        <skipped />
      </testcase>
    </testsuite>
  </testsuite>
</testsuites>`;

describe("Review Gate runner report parsing", () => {
  test("lists every test case with its status, including a failing node", () => {
    const cases = parseJUnitTestCases(failingJUnit);

    expect(cases).toEqual([
      { classname: "Example group", name: "passes & reports", file: "tooling/example.test.ts", line: 4, status: "passed" },
      { classname: "Example group", name: "fails on purpose", file: "tooling/example.test.ts", line: 5, status: "failed" },
      { classname: "Example group", name: "is skipped", file: "tooling/example.test.ts", line: 6, status: "skipped" },
    ]);
  });
});

function makeReportSource(options: {
  checkRuns: unknown[];
  runs: Record<number, unknown>;
  jobs: Record<string, unknown[]>;
  artifacts: Record<number, unknown[]>;
  files: Record<number, { provenance?: string; results?: string }>;
  commits: Record<string, unknown>;
  comparisons: Record<string, string>;
}) {
  const requests: string[] = [];
  const getPages = async (endpoint: string): Promise<unknown[]> => {
    requests.push(endpoint);
    if (endpoint.includes("/check-runs?")) return [{ check_runs: options.checkRuns }];
    if (endpoint.includes("/statuses?")) return [[]];
    const jobs = endpoint.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
    if (jobs) return [{ jobs: options.jobs[`${jobs[1]}/${jobs[2]}`] ?? [] }];
    const artifacts = endpoint.match(/\/actions\/runs\/(\d+)\/artifacts\?/);
    if (artifacts) return [{ artifacts: options.artifacts[Number(artifacts[1])] ?? [] }];
    throw new Error(`Unexpected pages endpoint: ${endpoint}`);
  };
  const getJson = async (endpoint: string): Promise<unknown> => {
    requests.push(endpoint);
    const run = endpoint.match(/\/actions\/runs\/(\d+)$/);
    if (run) return options.runs[Number(run[1])];
    const commit = endpoint.match(/\/git\/commits\/([0-9a-f]{40})$/);
    if (commit) return options.commits[commit[1]];
    const compare = endpoint.match(/\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/);
    if (compare) return { status: options.comparisons[`${compare[1]}...${compare[2]}`] };
    throw new Error(`Unexpected JSON endpoint: ${endpoint}`);
  };
  const readArtifactFiles = async (artifactId: number) => {
    requests.push(`artifact:${artifactId}`);
    return options.files[artifactId] ?? {};
  };
  return { deps: { getPages, getJson, readArtifactFiles }, requests };
}

const matchingRunUrl = "https://github.com/ptstory/tracer-workflow/actions/runs/9002";
const matchingProperties = `    <properties>
      <property name="ci" value="${matchingRunUrl}" />
      <property name="commit" value="${mergeSha}" />
    </properties>`;
const failingJUnitWithIdentity = failingJUnit
  .replace('    <testsuite name="Example group"', `${matchingProperties}\n    <testsuite name="Example group"`);
const passingJUnit = failingJUnitWithIdentity
  .replace("<failure type=\"AssertionError\" />", "")
  .replace("fails on purpose", "also passes")
  .replaceAll('failures="1"', 'failures="0"');

// Captured from Bun 1.4.5 with `bun test sample.test.ts --reporter=junit
// --reporter-outfile=results.xml`, with CI identity properties injected.
const genuineBunJUnit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4" assertions="2" failures="1" skipped="2" time="0.013715">
  <testsuite name="sample.test.ts" file="sample.test.ts" tests="4" assertions="2" failures="1" skipped="2" time="0.00615" hostname="Mac.localdomain">
    <testsuite name="sample" file="sample.test.ts" line="3" tests="4" assertions="2" failures="1" skipped="2" time="0.001" hostname="Mac.localdomain">
      <testcase name="passes" classname="sample" time="0.000376" file="sample.test.ts" line="4" assertions="1" />
      <testcase name="fails" classname="sample" time="0.001744" file="sample.test.ts" line="7" assertions="1">
        <failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 2&#10;Received: 1&#10;">AssertionError: expect(received).toBe(expected)&#10;&#10;Expected: 2&#10;Received: 1&#10;&#10;      at sample.test.ts:8:15&#10;</failure>
      </testcase>
      <testcase name="skipped" classname="sample" time="0" file="sample.test.ts" line="10" assertions="0">
        <skipped />
      </testcase>
      <testcase name="todo item" classname="sample" time="0" file="sample.test.ts" line="13" assertions="0">
        <skipped message="TODO" />
      </testcase>
    </testsuite>
  </testsuite>
</testsuites>`;
const genuineBunJUnitWithIdentity = genuineBunJUnit
  .replace('    <testsuite name="sample"', `${matchingProperties}\n    <testsuite name="sample"`);

function reportSourceForRerun(latestArtifactFiles: { provenance?: string; results?: string } = {
  provenance: JSON.stringify(testReportProvenance),
  results: passingJUnit,
}) {
  const supersededCheck = { ...latestTestCheck, id: 21, details_url: "https://github.com/ptstory/tracer-workflow/actions/runs/9001/job/21" };
  return makeReportSource({
    checkRuns: [supersededCheck, latestTestCheck],
    runs: { 9002: { ...testReportRun, test_job_id: undefined } },
    jobs: { "9002/2": [{ id: 22, name: "test" }, { id: 23, name: "typecheck" }] },
    artifacts: { 9001: reportArtifacts(9001, 1), 9002: reportArtifacts(9002, 2) },
    files: {
      9001: { provenance: JSON.stringify({ ...testReportProvenance, run_id: 9001, run_attempt: 1, test_job_id: 21 }), results: passingJUnit },
      9002: latestArtifactFiles,
    },
    commits: {
      [mergeSha]: testReportCommit,
      [reviewedHeadSha]: testReportHeadCommit,
      [newerBaseSha]: testedBaseCommit,
    },
    comparisons: { [`${otherHeadSha}...${newerBaseSha}`]: "ahead" },
  });
}

describe("Review Gate runner report acquisition", () => {
  test("selects, validates and parses the latest same-head rerun's report end to end", async () => {
    const { deps, requests } = reportSourceForRerun();

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("valid");
    expect(report.artifact_name).toBe("bun-test-results-9002-2");
    expect(report.test_cases?.map((testCase) => `${testCase.status} ${testCase.name}`)).toEqual([
      "passed passes & reports",
      "passed also passes",
      "skipped is skipped",
    ]);
    expect(requests).toContain("/repos/ptstory/tracer-workflow/actions/runs/9002/attempts/2/jobs?per_page=100");
    expect(requests).toContain("artifact:9002");
    expect(requests).not.toContain("artifact:9001");
  });

  test("rejects a report whose failing testcase is missing while its declared totals still claim the failure", async () => {
    const missingFailingCase = failingJUnitWithIdentity.replace(
      `      <testcase name="fails on purpose" classname="Example group" time="0.001" file="tooling/example.test.ts" line="5" assertions="1">\n        <failure type="AssertionError" />\n      </testcase>\n`,
      "",
    );
    const { deps } = reportSourceForRerun({ provenance: JSON.stringify(testReportProvenance), results: missingFailingCase });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("invalid");
    expect(report.reason).toContain("totals");
    expect(report.test_cases).toBeUndefined();
  });

  test("rejects a report whose failure child was removed while its declared totals still claim a failure", async () => {
    const removedFailure = failingJUnitWithIdentity.replace('<failure type="AssertionError" />', "");
    const { deps } = reportSourceForRerun({ provenance: JSON.stringify(testReportProvenance), results: removedFailure });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("invalid");
    expect(report.reason).toContain("totals");
    expect(report.test_cases).toBeUndefined();
  });

  test("accepts a genuine Bun 1.4.5 report with passes, failures, skips, and todos", async () => {
    const { deps } = reportSourceForRerun({ provenance: JSON.stringify(testReportProvenance), results: genuineBunJUnitWithIdentity });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("valid");
    expect(report.test_cases?.map((testCase) => `${testCase.status} ${testCase.name}`)).toEqual([
      "passed passes",
      "failed fails",
      "skipped skipped",
      "skipped todo item",
    ]);
  });

  test.each([
    ["older run", passingJUnit.replace(matchingRunUrl, matchingRunUrl.replace("9002", "9001")), "run identity"],
    ["newer run", passingJUnit.replace(matchingRunUrl, matchingRunUrl.replace("9002", "9003")), "run identity"],
    ["different repository", passingJUnit.replace(matchingRunUrl, matchingRunUrl.replace("ptstory/", "other/")), "run identity"],
    ["PR head instead of tested commit", passingJUnit.replace(mergeSha, reviewedHeadSha), "commit identity"],
    ["unrelated commit", passingJUnit.replace(mergeSha, otherHeadSha), "commit identity"],
    ["missing properties", passingJUnit.replace(matchingProperties, ""), "run identity"],
    ["commented-out properties", passingJUnit.replace(matchingProperties, `<!--${matchingProperties}-->`), "run identity"],
    ["conflicting file suite", passingJUnit.replace("</testsuites>", `<testsuite>${matchingProperties.replace(mergeSha, otherHeadSha)}</testsuite></testsuites>`), "commit identity"],
    ["duplicate run properties", passingJUnit.replace("</properties>", `<property name="ci" value="${matchingRunUrl}" /></properties>`), "run identity"],
    ["missing file suite properties", passingJUnit.replace("</testsuites>", '<testsuite><testcase name="unbound" /></testsuite></testsuites>'), "run identity"],
    ["testcase outside a suite", passingJUnit.replace("</testsuites>", '<testcase name="unbound" /></testsuites>'), "malformed Bun JUnit XML"],
    ["nested status in testcase", passingJUnit.replace('<skipped />', '<wrapper><failure /></wrapper>'), "malformed Bun JUnit XML"],
    ["conflicting nested suite identity", passingJUnit.replace(/(<testsuite name="Example group"[^>]*>)/, `$1${matchingProperties.replace(mergeSha, otherHeadSha)}`), "malformed Bun JUnit XML"],
    ["missing testcase name", passingJUnit.replace('name="also passes" ', ""), "malformed Bun JUnit XML"],
    ["text masquerading as a status", passingJUnit.replace("<skipped />", "&lt;skipped /&gt;"), "malformed Bun JUnit XML"],
  ])("rejects Bun XML with untrusted test evidence (%s)", async (_label, results, reason) => {
    const { deps } = reportSourceForRerun({ provenance: JSON.stringify(testReportProvenance), results });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("invalid");
    expect(report.reason).toContain(reason);
    expect(report.test_cases).toBeUndefined();
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["array-like object", { 0: newerBaseSha, 1: reviewedHeadSha, length: 2 }],
    ["non-string entry", [newerBaseSha, 42]],
  ])(
    "rejects schema-2 provenance without a valid tested_parent_shas array (%s)",
    async (_label, parents) => {
      const { deps } = reportSourceForRerun({
        provenance: JSON.stringify({ ...testReportProvenance, tested_parent_shas: parents }),
        results: passingJUnit,
      });

      const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

      expect(report.state).toBe("invalid");
      expect(report.reason).toContain("tested_parent_shas");
      expect(report.test_cases).toBeUndefined();
    },
  );

  test.each([
    ["missing document and suite closes", passingJUnit.slice(0, passingJUnit.lastIndexOf("  </testsuite>"))],
    ["unfinished last tag", passingJUnit.slice(0, -1)],
    ["mismatched nesting", passingJUnit.replace("</testsuite>", "</testcase>")],
    ["second root", `${passingJUnit}<testsuites/>`],
    ["duplicate attribute", passingJUnit.replace('name="also passes"', 'name="also passes" name="duplicate"')],
    ["invalid numeric entity", passingJUnit.replace("&amp;", "&#x110000;")],
    ["unknown entity", passingJUnit.replace("&amp;", "&unknown;")],
    ["unfinished comment", `${passingJUnit}<!--`],
    ["trailing garbage", `${passingJUnit}extra`],
    ["unclosed failure child", failingJUnit.replace('<failure type="AssertionError" />', '<failure type="AssertionError">')],
  ])("rejects malformed Bun XML (%s) without exposing test cases", async (_label, results) => {
    const { deps } = reportSourceForRerun({ provenance: JSON.stringify(testReportProvenance), results });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("invalid");
    expect(report.reason).toContain("malformed Bun JUnit XML");
    expect(report.test_cases).toBeUndefined();
  });

  test("reports the latest attempt invalid instead of falling back when its report is unreadable", async () => {
    const { deps, requests } = reportSourceForRerun({ results: passingJUnit });

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, deps);

    expect(report.state).toBe("invalid");
    expect(report.test_cases).toBeUndefined();
    expect(requests).not.toContain("artifact:9001");
  });
});


describe("Review Gate runner report download failure", () => {
  test("reports the latest attempt invalid, naming the download failure, when its artifact cannot be read", async () => {
    const { deps, requests } = reportSourceForRerun();
    const failingDeps = { ...deps, readArtifactFiles: async () => { throw new Error("artifact host refused the download"); } };

    const report = await acquireLatestTestReport(repoOwner, "tracer-workflow", reviewedHeadSha, failingDeps);

    expect(report.state).toBe("invalid");
    expect(report.artifact_name).toBe("bun-test-results-9002-2");
    expect(report.reason).toContain("artifact host refused the download");
    expect(requests).not.toContain("artifact:9001");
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
