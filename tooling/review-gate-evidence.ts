import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  schema: 2;
  repository: string;
  event: string;
  workflow: string;
  run_id: number;
  run_number: number;
  run_attempt: number;
  test_job_id: number | null;
  checkout_model: "merge-ref" | "head";
  head_sha: string;
  head_tree_sha: string | null;
  event_base_sha: string | null;
  tested_sha: string;
  tested_tree_sha: string;
  tested_parent_shas: string[];
  tested_base_sha: string | null;
  tested_base_tree_sha: string | null;
  errors: string[];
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

export type TestReportValidationInput = {
  checkRuns: CheckRun[];
  artifacts: TestReportArtifact[];
  workflowRun: AssociatedWorkflowRun;
  provenance: TestReportProvenance | undefined;
  testedCommit: TestedCommit | undefined;
  headCommit: Pick<TestedCommit, "sha" | "tree"> | undefined;
  // The merge commit's first parent as GitHub reports it, not as the provenance file claims it.
  testedBaseCommit: Pick<TestedCommit, "sha" | "tree"> | undefined;
  // GitHub's compare status for event_base...tested_base. "identical" or "ahead" means the tested
  // base is the event base or a later commit on the same branch history.
  baseComparisonStatus: string | undefined;
  expected: { owner: string; repo: string; headSha: string };
};

type ArtifactSelection =
  | { done: TestReportSelection }
  | { done?: undefined; latestTestCheck: CheckRun; artifactName: string; artifact: TestReportArtifact };

function selectLatestTestArtifact(
  input: Pick<TestReportValidationInput, "checkRuns" | "artifacts" | "workflowRun" | "expected">,
): ArtifactSelection {
  const { checkRuns, artifacts, workflowRun, expected } = input;
  const latestTestCheck = selectLatestCheckRuns(checkRuns)
    .find((checkRun) => checkRun.name === "test" && checkRun.app?.slug === "github-actions");
  if (!latestTestCheck) {
    return { done: { state: "absent", artifact_name: "", reason: "No GitHub Actions test check exists for this head" } };
  }
  const runIdMatch = latestTestCheck.details_url?.match(/\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/job\/(\d+)/);
  if (!runIdMatch || Number(runIdMatch[1]) !== workflowRun.id || Number(runIdMatch[3]) !== workflowRun.test_job_id
    || latestTestCheck.id !== workflowRun.test_job_id
    || (runIdMatch[2] !== undefined && Number(runIdMatch[2]) !== workflowRun.run_attempt)
    || (latestTestCheck.run_attempt != null && latestTestCheck.run_attempt !== workflowRun.run_attempt)) {
    return { done: { state: "invalid", check_run: latestTestCheck, artifact_name: "", reason: "The latest test check is not associated with the supplied workflow run attempt" } };
  }
  const artifactName = `bun-test-results-${workflowRun.id}-${workflowRun.run_attempt}`;
  const matchingArtifacts = artifacts.filter((artifact) => artifact.name === artifactName && artifact.workflow_run?.id === workflowRun.id);
  if (matchingArtifacts.length !== 1 || matchingArtifacts[0].expired) {
    return { done: { state: "absent", check_run: latestTestCheck, artifact_name: artifactName, reason: "The latest test attempt has no unique, unexpired report artifact" } };
  }
  const artifact = matchingArtifacts[0];
  if (artifact.workflow_run?.head_sha !== expected.headSha || latestTestCheck.head_sha !== expected.headSha
    || workflowRun.head_sha !== expected.headSha || workflowRun.pull_requests?.[0]?.head.sha !== expected.headSha) {
    return { done: { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, reason: "The selected check, run, or artifact belongs to a different PR head" } };
  }
  if (workflowRun.event !== "pull_request" || workflowRun.pull_requests?.length !== 1) {
    return { done: { state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, reason: "The workflow run is not associated with exactly one pull request" } };
  }
  return { latestTestCheck, artifactName, artifact };
}

const fullSha = /^[0-9a-f]{40}$/;

export function validateLatestTestReport(input: TestReportValidationInput): TestReportSelection {
  const selection = selectLatestTestArtifact(input);
  if (selection.done) return selection.done;
  const { latestTestCheck, artifactName } = selection;
  const { workflowRun, provenance, testedCommit, headCommit, testedBaseCommit, baseComparisonStatus, expected } = input;
  const invalid = (reason: string): TestReportSelection =>
    ({ state: "invalid", check_run: latestTestCheck, artifact_name: artifactName, provenance, reason });
  const pullRequest = workflowRun.pull_requests![0];
  if (!provenance || !testedCommit || !headCommit || !testedBaseCommit || baseComparisonStatus === undefined) {
    return invalid("The report provenance or commit metadata is unavailable");
  }
  if (provenance.schema !== 2 || typeof provenance.tested_base_sha !== "string") {
    return invalid("The report provenance predates the tested-base record, so the tested merge tree cannot be reconciled");
  }
  if (!Array.isArray(provenance.errors) || !provenance.errors.every((error) => typeof error === "string")) {
    return invalid("The report provenance has an invalid errors array");
  }
  if (provenance.errors.length > 0) {
    return invalid(`The provenance step recorded errors: ${provenance.errors.join("; ")}`);
  }
  if (!Array.isArray(provenance.tested_parent_shas)
    || !provenance.tested_parent_shas.every((sha) => typeof sha === "string" && fullSha.test(sha))) {
    return invalid("The report provenance has an invalid tested_parent_shas array");
  }
  if (provenance.test_job_id === null || provenance.test_job_id !== workflowRun.test_job_id) {
    return invalid("The provenance does not name the latest test job");
  }
  const expectedRepository = `${expected.owner}/${expected.repo}`;
  if (provenance.repository !== expectedRepository || provenance.event !== workflowRun.event || provenance.workflow !== "CI"
    || provenance.run_id !== workflowRun.id || provenance.run_number !== workflowRun.run_number
    || provenance.run_attempt !== workflowRun.run_attempt || provenance.head_sha !== expected.headSha
    || provenance.event_base_sha !== pullRequest.base.sha) {
    return invalid("The report provenance does not match the selected check, workflow run, or PR");
  }
  if (provenance.checkout_model !== "merge-ref" || provenance.tested_sha !== testedCommit.sha
    || provenance.tested_tree_sha !== testedCommit.tree.sha || !fullSha.test(provenance.tested_tree_sha)
    || headCommit.sha !== expected.headSha || provenance.head_tree_sha !== headCommit.tree.sha) {
    return invalid("The report provenance does not match the tested merge commit or the PR head tree on GitHub");
  }
  const parentShas = testedCommit.parents.map((parent) => parent.sha);
  if (parentShas.length !== 2 || parentShas[1] !== expected.headSha || parentShas[0] !== testedBaseCommit.sha
    || provenance.tested_parent_shas.length !== 2
    || provenance.tested_parent_shas[0] !== parentShas[0] || provenance.tested_parent_shas[1] !== parentShas[1]) {
    return invalid("The checked-out commit is not a merge of the PR head into the base commit GitHub reports as its first parent");
  }
  if (provenance.tested_base_sha !== testedBaseCommit.sha || provenance.tested_base_tree_sha !== testedBaseCommit.tree.sha) {
    return invalid("The recorded tested base does not match the merge commit's first parent and its tree on GitHub");
  }
  if (baseComparisonStatus !== "identical" && baseComparisonStatus !== "ahead") {
    return invalid(`The tested base does not descend from the event base (GitHub compare status: ${baseComparisonStatus})`);
  }
  return { state: "valid", check_run: latestTestCheck, artifact_name: artifactName, provenance };
}

export type TestCaseResult = {
  classname: string;
  name: string;
  file: string;
  line: number;
  status: "passed" | "failed" | "skipped";
};

const invalidXmlCharacter = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const xmlWhitespaceOnly = /^[ \t\r\n]*$/;

function malformedBunJUnit(): never {
  throw new Error("malformed Bun JUnit XML");
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);)?/g, (_match, entity?: string) => {
    if (!entity) return malformedBunJUnit();
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return "\"";
    if (entity === "apos") return "'";
    const code = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    if (code > 0x10ffff) return malformedBunJUnit();
    const character = String.fromCodePoint(code);
    if (invalidXmlCharacter.test(character)) return malformedBunJUnit();
    return character;
  });
}

function xmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = Object.create(null);
  for (const match of source.matchAll(/([A-Za-z_][\w.-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/g)) {
    if (Object.hasOwn(attributes, match[1])) return malformedBunJUnit();
    attributes[match[1]] = decodeXmlEntities(match[2] ?? match[3]);
  }
  return attributes;
}

type JUnitElement = { tag: string; attributes: Record<string, string>; children: JUnitElement[] };
const junitTextElements = new Set(["failure", "error", "skipped", "system-out", "system-err"]);

function parseBunJUnitDocument(source: string): JUnitElement {
  if (invalidXmlCharacter.test(source)) return malformedBunJUnit();
  const xml = source.replace(/^\uFEFF/, "").replace(
    /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])(?:UTF-8|utf-8)\2)?[ \t\r\n]*\?>/,
    "",
  );
  const token = /<([A-Za-z_][\w.-]*)((?:[ \t\r\n]+[A-Za-z_][\w.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>|<\/([A-Za-z_][\w.-]*)[ \t\r\n]*>|(<!--(?:[^-]|-(?!-))*-->)|(<!\[CDATA\[[\s\S]*?\]\]>)|([^<]+)/y;
  const stack: JUnitElement[] = [];
  let root: JUnitElement | undefined;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (!match) return malformedBunJUnit();
    const [, opening, attributes, selfClose, closing, comment, cdata, text] = match;
    const parent = stack.at(-1);
    if (opening) {
      const element: JUnitElement = { tag: opening, attributes: xmlAttributes(attributes), children: [] };
      if (parent) parent.children.push(element);
      else if (root || opening !== "testsuites") return malformedBunJUnit();
      else root = element;
      if (!selfClose) stack.push(element);
    } else if (closing) {
      if (stack.pop()?.tag !== closing) return malformedBunJUnit();
    } else if (comment) {
      if (comment.endsWith("--->")) return malformedBunJUnit();
    } else if (cdata) {
      if (!parent || !junitTextElements.has(parent.tag)) return malformedBunJUnit();
    } else if (parent && junitTextElements.has(parent.tag)) {
      if (text.includes("]]>")) return malformedBunJUnit();
      decodeXmlEntities(text);
    } else if (!xmlWhitespaceOnly.test(text)) {
      return malformedBunJUnit();
    }
  }
  if (!root || stack.length !== 0) return malformedBunJUnit();
  return root;
}

// Bun's JUnit reporter writes one <testcase> per test, with <failure>/<error> or <skipped> children.
function junitTestCaseStatus(element: JUnitElement): TestCaseResult["status"] {
  return element.children.some((child) => child.tag === "failure" || child.tag === "error") ? "failed"
    : element.children.some((child) => child.tag === "skipped") ? "skipped" : "passed";
}

function junitTestCaseResult(element: JUnitElement): TestCaseResult {
  return {
    classname: element.attributes.classname ?? "",
    name: element.attributes.name ?? "",
    file: element.attributes.file ?? "",
    line: Number(element.attributes.line ?? 0),
    status: junitTestCaseStatus(element),
  };
}

function collectJUnitTestCases(root: JUnitElement): TestCaseResult[] {
  const cases: TestCaseResult[] = [];
  if (root.children.some((child) => child.tag !== "testsuite")) return malformedBunJUnit();
  const pending = root.children.map((element) => ({ element, fileSuite: true })).reverse();
  while (pending.length > 0) {
    const { element, fileSuite } = pending.pop()!;
    const { tag, attributes, children } = element;
    if (tag === "testsuite") {
      let hasProperties = false;
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (child.tag === "testsuite" || child.tag === "testcase") pending.push({ element: child, fileSuite: false });
        else if (child.tag === "properties" && fileSuite && !hasProperties
          && child.children.every((property) => property.tag === "property" && property.children.length === 0)) {
          hasProperties = true;
        } else return malformedBunJUnit();
      }
      continue;
    }
    if (!attributes.name?.trim() || children.some((child) => !junitTextElements.has(child.tag) || child.children.length > 0)) {
      return malformedBunJUnit();
    }
    cases.push(junitTestCaseResult(element));
  }
  return cases;
}

type JUnitTotals = { tests: number; failures: number; skipped: number };

function declaredJUnitTotals(element: JUnitElement): JUnitTotals | undefined {
  const { tests, failures, skipped } = element.attributes;
  if (tests === undefined || failures === undefined || skipped === undefined
    || !/^\d+$/.test(tests) || !/^\d+$/.test(failures) || !/^\d+$/.test(skipped)) {
    return undefined;
  }
  return { tests: Number(tests), failures: Number(failures), skipped: Number(skipped) };
}

function countJUnitTotals(testCases: TestCaseResult[]): JUnitTotals {
  return {
    tests: testCases.length,
    failures: testCases.filter((testCase) => testCase.status === "failed").length,
    skipped: testCases.filter((testCase) => testCase.status === "skipped").length,
  };
}

function collectSuiteTestCases(element: JUnitElement): TestCaseResult[] {
  const cases: TestCaseResult[] = [];
  const pending = [...element.children].reverse();
  while (pending.length > 0) {
    const child = pending.pop()!;
    if (child.tag === "testcase") cases.push(junitTestCaseResult(child));
    else if (child.tag === "testsuite") {
      for (let index = child.children.length - 1; index >= 0; index--) pending.push(child.children[index]);
    }
  }
  return cases;
}

function junitTotalsMismatch(root: JUnitElement, testCases: TestCaseResult[]): string | undefined {
  const label = (element: JUnitElement) =>
    element.tag === "testsuites" ? "report" : `testsuite ${element.attributes.name ?? ""}`;
  const compare = (element: JUnitElement, cases: TestCaseResult[]): string | undefined => {
    const declared = declaredJUnitTotals(element);
    if (!declared) return `${label(element)} does not declare integer tests, failures, and skipped totals`;
    const found = countJUnitTotals(cases);
    if (declared.tests === found.tests && declared.failures === found.failures && declared.skipped === found.skipped) {
      return undefined;
    }
    return `${label(element)} declares tests=${declared.tests} failures=${declared.failures} skipped=${declared.skipped}, but its test cases total tests=${found.tests} failures=${found.failures} skipped=${found.skipped}`;
  };
  const rootMismatch = compare(root, testCases);
  if (rootMismatch) return rootMismatch;
  const pending = [...root.children].reverse();
  while (pending.length > 0) {
    const element = pending.pop()!;
    if (element.tag !== "testsuite") continue;
    const mismatch = compare(element, collectSuiteTestCases(element));
    if (mismatch) return mismatch;
    for (let index = element.children.length - 1; index >= 0; index--) {
      if (element.children[index].tag === "testsuite") pending.push(element.children[index]);
    }
  }
  return undefined;
}

export function parseJUnitTestCases(xml: string): TestCaseResult[] {
  const document = parseBunJUnitDocument(xml);
  const testCases = collectJUnitTestCases(document);
  if (junitTotalsMismatch(document, testCases)) return malformedBunJUnit();
  return testCases;
}

function bunJUnitIdentityMismatch(root: JUnitElement, runUrl: string, testedSha: string | undefined): string | undefined {
  for (const suite of root.children) {
    const properties = suite.children.filter((child) => child.tag === "properties").flatMap((group) => group.children);
    const run = properties.filter((property) => property.attributes.name === "ci");
    const commit = properties.filter((property) => property.attributes.name === "commit");
    if (run.length !== 1 || run[0].attributes.value !== runUrl) return "run identity does not match the selected workflow run";
    if (!testedSha || commit.length !== 1 || commit[0].attributes.value !== testedSha) return "commit identity does not match the tested commit";
  }
  return undefined;
}

export type ReportArtifactFiles = { provenance?: string; results?: string };

export type TestReportDeps = {
  getPages: EvidencePages;
  getJson: (endpoint: string) => Promise<unknown>;
  readArtifactFiles: (artifactId: number) => Promise<ReportArtifactFiles>;
};

export type LatestTestReport = TestReportSelection & { test_cases?: TestCaseResult[] };

function collectArray(pages: unknown[], key: string): Record<string, unknown>[] {
  return pages.flatMap((page) => {
    const items = asRecord(page)[key];
    if (!Array.isArray(items)) throw new Error(`GitHub returned a page without ${key}`);
    return items.map((item) => asRecord(item));
  });
}

async function getJsonOrUndefined<T>(getJson: TestReportDeps["getJson"], endpoint: string): Promise<T | undefined> {
  try {
    return (await getJson(endpoint)) as T;
  } catch {
    return undefined;
  }
}

// Selects the latest test check on the exact head, reads only that attempt's artifact, reconciles its
// provenance with GitHub's own commit records, and parses the JUnit report. It never falls back to an
// earlier attempt's report.
export async function acquireLatestTestReport(
  owner: string,
  repo: string,
  headSha: string,
  deps: TestReportDeps,
): Promise<LatestTestReport> {
  const repoPath = `/repos/${owner}/${repo}`;
  const checkRuns = collectCheckRuns(await deps.getPages(`${repoPath}/commits/${headSha}/check-runs?per_page=100`))
    .filter((checkRun) => checkRun.head_sha === headSha);
  const latestTestCheck = selectLatestCheckRuns(checkRuns).find((checkRun) => checkRun.name === "test" && checkRun.app?.slug === "github-actions");
  if (!latestTestCheck) {
    return { state: "absent", artifact_name: "", reason: "No GitHub Actions test check exists for this head" };
  }
  const { runId } = checkRunAssociation(latestTestCheck);
  const run = await getJsonOrUndefined<AssociatedWorkflowRun>(deps.getJson, `${repoPath}/actions/runs/${runId}`);
  if (!run) {
    return { state: "invalid", check_run: latestTestCheck, artifact_name: "", reason: "The latest test check's workflow run could not be read" };
  }
  const jobs = collectArray(await deps.getPages(`${repoPath}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`), "jobs");
  const testJobs = jobs.filter((job) => job.name === "test");
  const workflowRun: AssociatedWorkflowRun = { ...run, test_job_id: testJobs.length === 1 ? Number(testJobs[0].id) : undefined };
  const artifacts = collectArray(await deps.getPages(`${repoPath}/actions/runs/${run.id}/artifacts?per_page=100`), "artifacts") as unknown as TestReportArtifact[];
  const selection = selectLatestTestArtifact({ checkRuns, artifacts, workflowRun, expected: { owner, repo, headSha } });
  if (selection.done) return selection.done;

  let files: ReportArtifactFiles;
  try {
    files = await deps.readArtifactFiles(selection.artifact.id);
  } catch (error) {
    return {
      state: "invalid",
      check_run: selection.latestTestCheck,
      artifact_name: selection.artifactName,
      reason: `The latest test attempt's artifact could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let provenance: TestReportProvenance | undefined;
  try {
    provenance = files.provenance === undefined ? undefined : JSON.parse(files.provenance) as TestReportProvenance;
  } catch {
    provenance = undefined;
  }
  const testedSha = typeof provenance?.tested_sha === "string" && fullSha.test(provenance.tested_sha) ? provenance.tested_sha : undefined;
  const testedCommit = testedSha ? await getJsonOrUndefined<TestedCommit>(deps.getJson, `${repoPath}/git/commits/${testedSha}`) : undefined;
  const headCommit = await getJsonOrUndefined<TestedCommit>(deps.getJson, `${repoPath}/git/commits/${headSha}`);
  const testedBaseSha = testedCommit?.parents?.[0]?.sha;
  const eventBaseSha = run.pull_requests?.[0]?.base.sha;
  const testedBaseCommit = testedBaseSha && fullSha.test(testedBaseSha)
    ? await getJsonOrUndefined<TestedCommit>(deps.getJson, `${repoPath}/git/commits/${testedBaseSha}`)
    : undefined;
  const comparison = testedBaseSha && eventBaseSha && fullSha.test(testedBaseSha) && fullSha.test(eventBaseSha)
    ? await getJsonOrUndefined<{ status?: string }>(deps.getJson, `${repoPath}/compare/${eventBaseSha}...${testedBaseSha}`)
    : undefined;

  const result = validateLatestTestReport({
    checkRuns,
    artifacts,
    workflowRun,
    provenance,
    testedCommit,
    headCommit,
    testedBaseCommit,
    baseComparisonStatus: comparison?.status,
    expected: { owner, repo, headSha },
  });
  if (result.state !== "valid") return result;
  if (files.results === undefined) {
    return { ...result, state: "invalid", reason: "The latest test attempt's artifact has no test-results.xml" };
  }
  let document: JUnitElement;
  let testCases: TestCaseResult[];
  try {
    document = parseBunJUnitDocument(files.results);
    testCases = collectJUnitTestCases(document);
  } catch {
    return { ...result, state: "invalid", reason: "The latest test attempt's test-results.xml is malformed Bun JUnit XML" };
  }
  const runUrl = `https://github.com/${owner}/${repo}/actions/runs/${workflowRun.id}`;
  const mismatch = bunJUnitIdentityMismatch(document, runUrl, testedSha);
  if (mismatch) {
    return { ...result, state: "invalid", reason: `The latest test attempt's test-results.xml ${mismatch}` };
  }
  if (testCases.length === 0) {
    return { ...result, state: "invalid", reason: "The latest test attempt's test-results.xml lists no test cases" };
  }
  const totalsMismatch = junitTotalsMismatch(document, testCases);
  if (totalsMismatch) {
    return {
      ...result,
      state: "invalid",
      reason: `The latest test attempt's test-results.xml totals disagree with its test cases: ${totalsMismatch}`,
    };
  }
  return { ...result, test_cases: testCases };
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

function getJsonWithGh(endpoint: string): Promise<unknown> {
  const result = spawnSync("gh", ["api", endpoint], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `gh api exited with status ${result.status}`);
  }
  return Promise.resolve(JSON.parse(result.stdout));
}

function readArtifactFilesWithGh(owner: string, repo: string) {
  return async (artifactId: number): Promise<ReportArtifactFiles> => {
    const directory = mkdtempSync(join(tmpdir(), "review-gate-artifact-"));
    const zipPath = join(directory, "artifact.zip");
    const download = spawnSync("gh", ["api", `/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`]);
    if (download.error) throw download.error;
    if (download.status !== 0) {
      // The redirect URL carries a signed token; keep only its host and path in the message.
      const detail = download.stderr.toString().trim().replace(/\?[^\s"]*/g, "?<signed query removed>");
      throw new Error(detail || `gh api exited with status ${download.status}`);
    }
    writeFileSync(zipPath, download.stdout);
    const readEntry = (entry: string): string | undefined => {
      const unzip = spawnSync("unzip", ["-p", zipPath, entry], { encoding: "utf8" });
      return unzip.status === 0 ? unzip.stdout : undefined;
    };
    return { provenance: readEntry("test-provenance.json"), results: readEntry("test-results.xml") };
  };
}

async function main(args: string[]): Promise<void> {
  const withTestReport = args.includes("--test-report");
  const [owner, repo, headSha, ...extra] = args.filter((arg) => arg !== "--test-report");
  if (!owner || !repo || !headSha || extra.length > 0 || !/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error("Usage: bun tooling/review-gate-evidence.ts <owner> <repo> <40-character-head-sha> [--test-report]");
  }
  const evidence = await acquireReviewGateEvidence(owner, repo, headSha, getPagesWithGh);
  if (!withTestReport) {
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    return;
  }
  const testReport = await acquireLatestTestReport(owner, repo, headSha, {
    getPages: getPagesWithGh,
    getJson: getJsonWithGh,
    readArtifactFiles: readArtifactFilesWithGh(owner, repo),
  });
  process.stdout.write(`${JSON.stringify({ evidence, test_report: testReport }, null, 2)}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
