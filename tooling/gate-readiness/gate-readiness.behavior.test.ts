import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireReviewGateEvidence } from "../review-gate-evidence";

const repoOwner = "ptstory";
const corbyRepository = "corby-server-scraper";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = join(repoRoot, ".github/workflows/gate-readiness.yml");
const workflow = readFileSync(workflowPath, "utf8");
const reviewGatePromptPath = join(repoRoot, "skills/review-gate/PROMPT.md");
const reviewGatePrompt = readFileSync(reviewGatePromptPath, "utf8");
const verdictContractPath = join(repoRoot, "skills/review-gate/references/verdict-contract.md");
const verdictContract = readFileSync(verdictContractPath, "utf8");

type Harness = {
  root: string;
  binDir: string;
  ghLog: string;
  commentLog: string;
  eventPath: string;
  scriptPath: string;
};

type WorkflowFixture = {
  eventName: "pull_request_target" | "workflow_call";
  eventPayload?: unknown;
  prNumber: number;
  pullJson?: unknown;
  labelCreateFailure?: { label: string; stderr: string; exitCode?: number };
  labels?: { name: string }[];
  commentsJson: unknown[];
  checkRunsJson: unknown[];
  statusesJson: unknown[];
  blockPulls?: boolean;
  /** Head SHA the live re-check sees; defaults to the evaluated head. */
  liveHeadSha?: string;
  liveHeadSequence?: string[];
  reviewerLogins?: string;
  pullRequestAction?: string;
  failure?: {
    endpointIncludes: string;
    method?: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  };
};

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "gate-readiness-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const ghLog = join(root, "gh.log");
  const commentLog = join(root, "comment.log");
  const eventPath = join(root, "event.json");
  const scriptPath = join(root, "workflow.sh");
  writeFileSync(ghLog, "", "utf8");
  writeFileSync(commentLog, "", "utf8");
  writeFileSync(eventPath, "{}", "utf8");
  writeFileSync(scriptPath, "", "utf8");
  chmodSync(scriptPath, 0o755);
  return { root, binDir, ghLog, commentLog, eventPath, scriptPath };
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function extractRunScript(): string {
  const lines = workflow.split("\n");
  const runIndex = lines.findLastIndex((line) => line.trim() === "run: |");
  if (runIndex < 0) throw new Error("could not locate Evaluate readiness script");

  const scriptLines: string[] = [];
  const indent = lines.slice(runIndex + 1).find((line) => line.trim().length > 0)?.match(/^ */)?.[0].length ?? 0;
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim().length === 0) {
      scriptLines.push("");
      continue;
    }

    if (!line.startsWith(" ".repeat(indent))) break;
    scriptLines.push(line.slice(indent));
  }

  return scriptLines.join("\n");
}

function writeGhStub(harness: Harness, fixture: WorkflowFixture): void {
  const fixtureHeadSha = ((fixture.pullJson ?? (fixture.eventPayload as { pull_request?: unknown } | undefined)?.pull_request ?? {}) as { head?: { sha?: string } }).head?.sha ?? "a".repeat(40);
  const ghScript = `#!/usr/bin/env node
const fs = require("node:fs");

const logPath = ${JSON.stringify(harness.ghLog)};
const commentPath = ${JSON.stringify(harness.commentLog)};
const fixture = ${JSON.stringify({
    blockPulls: fixture.blockPulls ?? false,
    eventName: fixture.eventName,
    eventPullRequest: (fixture.eventPayload as { pull_request?: unknown } | undefined)?.pull_request ?? null,
    liveHeadSha: fixture.liveHeadSha ?? null,
    liveHeadSequence: fixture.liveHeadSequence ?? null,
    pullJson: fixture.pullJson ?? null,
    labels: fixture.labels ?? (fixture.pullJson && typeof fixture.pullJson === "object" ? (fixture.pullJson as { labels?: { name: string }[] }).labels : undefined) ?? ((fixture.eventPayload as { pull_request?: { labels?: { name: string }[] } } | undefined)?.pull_request?.labels) ?? [],
    labelCreateFailure: fixture.labelCreateFailure ?? null,
    commentsJson: fixture.commentsJson,
    checkRunsJson: fixture.checkRunsJson.map((checkRun) => ({ head_sha: fixtureHeadSha, ...(checkRun as Record<string, unknown>) })),
    statusesJson: fixture.statusesJson,
    failure: fixture.failure ?? null,
  })};

const argv = process.argv.slice(2);
const endpoint = argv.find((arg) => arg.startsWith("repos/")) ?? "";
let body = "";
let method = "GET";
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "-X" && argv[i + 1]) method = argv[i + 1];
  if (argv[i].startsWith("body=")) body = argv[i].slice(5);
}
fs.appendFileSync(logPath, JSON.stringify({ argv, endpoint, method }) + "\\n");

if (fixture.labelCreateFailure && method === "POST" && endpoint === "repos/acme/repo/labels" && argv.includes("name=" + fixture.labelCreateFailure.label)) {
  process.stderr.write(fixture.labelCreateFailure.stderr);
  process.exit(fixture.labelCreateFailure.exitCode ?? 1);
}

if (fixture.failure && endpoint.includes(fixture.failure.endpointIncludes) && (!fixture.failure.method || method === fixture.failure.method)) {
  if (fixture.failure.stdout) {
    process.stdout.write(fixture.failure.stdout);
  }
  if (fixture.failure.stderr) {
    process.stderr.write(fixture.failure.stderr);
  }
  process.exit(fixture.failure.exitCode ?? 1);
}

if (body && (endpoint.includes("/issues/") || endpoint.includes("/labels"))) {
  fs.appendFileSync(commentPath, body + "\\n---\\n");
}

if (endpoint.includes("/pulls/")) {
  const countPath = logPath + ".pulls";
  const calls = (fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0) + 1;
  fs.writeFileSync(countPath, String(calls));
  if (fixture.blockPulls && calls >= 2) {
    process.stderr.write("GET /pulls/98 blocked\\n");
    process.exit(42);
  }
  const base = fixture.pullJson ?? fixture.eventPullRequest ?? {};
  const isRecheck = calls >= 2;
  const head = isRecheck && fixture.liveHeadSequence?.length
    ? { sha: fixture.liveHeadSequence[Math.min(calls - 2, fixture.liveHeadSequence.length - 1)] }
    : isRecheck && fixture.liveHeadSha ? { sha: fixture.liveHeadSha } : base.head;
  process.stdout.write(JSON.stringify({ ...base, head, labels: fixture.labels ?? base.labels ?? [] }));
  process.exit(0);
}

if (endpoint.includes("/issues/") && endpoint.includes("/comments") && method === "GET") {
  process.stdout.write(JSON.stringify(fixture.commentsJson));
  process.exit(0);
}

if (endpoint.includes("/commits/") && endpoint.includes("/check-runs")) {
  process.stdout.write(JSON.stringify({ check_runs: fixture.checkRunsJson }));
  process.exit(0);
}

if (endpoint.includes("/commits/") && endpoint.includes("/statuses")) {
  process.stdout.write(JSON.stringify(fixture.statusesJson));
  process.exit(0);
}

process.exit(0);
`;
  writeExecutable(join(harness.binDir, "gh"), ghScript);
}

function runWorkflow(fixture: WorkflowFixture) {
  const harness = makeHarness();
  if (fixture.eventPayload !== undefined) {
    writeFileSync(harness.eventPath, JSON.stringify(fixture.eventPayload, null, 2), "utf8");
  }
  writeGhStub(harness, fixture);
  writeFileSync(harness.scriptPath, extractRunScript(), "utf8");

  const result = spawnSync("bash", [harness.scriptPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${harness.binDir}:${process.env.PATH ?? ""}`,
      GH_TOKEN: "token",
      GITHUB_EVENT_NAME: fixture.eventName,
      GITHUB_EVENT_PATH: harness.eventPath,
      GITHUB_TOKEN: "token",
      PR_NUMBER: String(fixture.prNumber),
      REPOSITORY: "acme/repo",
      TRACER_REVIEWER_LOGINS: fixture.reviewerLogins ?? "reviewer",
      INPUT_PR_NUMBER: fixture.eventName === "workflow_call" ? String(fixture.prNumber) : "",
      INPUT_PULL_REQUEST_ACTION: fixture.pullRequestAction ?? (fixture.eventPayload as { action?: string } | undefined)?.action ?? "",
    },
    encoding: "utf8",
  });

  const ghLog = readFileSync(harness.ghLog, "utf8");
  const commentLog = readFileSync(harness.commentLog, "utf8");
  rmSync(harness.root, { recursive: true, force: true });
  return { result, ghLog, commentLog };
}

const currentReviewGateComment = {
  id: 902,
  user: { login: "reviewer" },
  body: "## review-gate: merge-candidate\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 1\nreviewed-files: 2\nblocking-set:\nnext-action: gh pr merge 98 --squash --match-head-commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
  created_at: "2026-01-01T00:00:00Z",
};
const prUrl = "https://github.com/acme/repo/pull/98";
const nextActionByVerdict = {
  "merge-candidate": "gh pr merge 98 --squash --match-head-commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "needs-fix": `from-pr-review ${prUrl}`,
  "needs-human": "gh pr view 98 --web",
  blocked: "gh pr checks 98",
};

describe(".github/workflows/gate-readiness.yml behavior", () => {
  test("rejects unset reviewer configuration before reading comments", () => {
    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98, reviewerLogins: " , ",
      commentsJson: [currentReviewGateComment], checkRunsJson: [], statusesJson: [],
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("TRACER_REVIEWER_LOGINS must contain at least one reviewer login");
    expect(commentLog).toBe("");
  });

  test("ignores newer non-allowlisted verdicts and reports their author", () => {
    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98, reviewerLogins: " other, reviewer ",
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [currentReviewGateComment, {
        user: { login: "attacker" },
        body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 2\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n",
        created_at: "2026-01-02T00:00:00Z",
      }],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- review gate verdict: merge-candidate");
    expect(commentLog).toContain("- ignored review-gate authors: attacker");
    expect(commentLog).toContain("- readiness: true");
  });

  test("an untrusted verdict alone cannot establish readiness", () => {
    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [{ ...currentReviewGateComment, user: { login: "attacker" } }],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- review gate state: ungated");
    expect(commentLog).toContain("- readiness: false");
  });
  test.each([
    ["merge-candidate", "gate:merge-candidate", "", "gh pr merge 98 --squash --match-head-commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    ["needs-fix", "gate:needs-fix", "src/api.ts", "from-pr-review https://github.com/acme/repo/pull/98"],
    ["needs-human", "gate:needs-human", "", "gh pr view 98 --web"],
    ["blocked", "gate:blocked", "", "gh pr checks 98"],
  ])("mirrors the current %s verdict as %s", (verdict, label, blockingSet, nextAction) => {
    const body = currentReviewGateComment.body
      .replace("merge-candidate", verdict)
      .replace("blocking-set:", `blocking-set: ${blockingSet}`)
      .replace(/next-action: [^\n]+/, `next-action: ${nextAction}`);
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [{ ...currentReviewGateComment, body }],
      checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).toContain(`"labels[]=${label}"`);
    expect(ghLog).toContain("gate:merge-candidate");
  });

  test("normalizes uppercase verdict head SHAs before comparing with GitHub metadata", () => {
    const body = currentReviewGateComment.body.replace(/a{40}/, "A".repeat(40));
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "a".repeat(40) }, body: "Closes #97", labels: [] },
      commentsJson: [{ ...currentReviewGateComment, body }],
      checkRunsJson: [], statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- review gate state: current");
    expect(ghLog).toContain("labels[]=gate:merge-candidate");
  });

  test("removes an existing stale verdict label without deleting absent labels", () => {
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, body: "Closes #97", labels: [{ name: "gate:merge-candidate" }] },
      commentsJson: [currentReviewGateComment], checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:merge-candidate","method":"DELETE"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:needs-fix","method":"DELETE"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:needs-human","method":"DELETE"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:blocked","method":"DELETE"');
  });

  test("stops synchronize cleanup after the head moves between label deletions", () => {
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const { result, ghLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        action: "synchronize",
        pull_request: {
          number: 98,
          head: { sha: headSha },
          body: "Closes #97",
          labels: [{ name: "gate:needs-fix" }, { name: "gate:needs-human" }],
        },
      },
      prNumber: 98,
      liveHeadSequence: [headSha, headSha, "cccccccccccccccccccccccccccccccccccccccc"],
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate%3Aneeds-fix","method":"DELETE"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate%3Aneeds-human","method":"DELETE"');
    expect(result.stderr).toContain("PR head moved from bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb to cccccccccccccccccccccccccccccccccccccccc before DELETE repos/acme/repo/issues/98/labels/gate%3Aneeds-human");
  });

  test("synchronize after a needs-fix verdict removes every gate label", () => {
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const needsFixComment = {
      ...currentReviewGateComment,
      body: currentReviewGateComment.body.replace(/merge-candidate/g, "needs-fix").replace(/a{40}/, headSha),
    };
    const { result, ghLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        action: "synchronize",
        pull_request: {
          number: 98,
          head: { sha: headSha },
          body: "Closes #97",
          labels: [{ name: "gate:needs-fix" }, { name: "gate:custom-state" }, { name: "gate:ready" }, { name: "triage" }],
        },
      },
      prNumber: 98,
      commentsJson: [needsFixComment],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    for (const label of ["gate:needs-fix", "gate:custom-state", "gate:ready"]) {
      expect(ghLog).toContain(`"endpoint":"repos/acme/repo/issues/98/labels/${encodeURIComponent(label)}","method":"DELETE"`);
    }
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/triage","method":"DELETE"');
    expect(ghLog).not.toContain('"method":"POST"');
  });

  test("a superseded synchronize event does not clear labels from a newer head", () => {
    const eventHeadSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const { result, ghLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        action: "synchronize",
        pull_request: {
          number: 98,
          head: { sha: eventHeadSha },
          body: "Closes #97",
          labels: [{ name: "gate:needs-human" }],
        },
      },
      prNumber: 98,
      liveHeadSha: "cccccccccccccccccccccccccccccccccccccccc",
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).not.toContain('"method":"DELETE"');
    expect(result.stderr).toContain("PR head moved before synchronize cleanup");
  });

  test("does not delete absent verdict labels when no trusted verdict exists", () => {
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [{ name: "triage" }] },
      commentsJson: [], checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).not.toContain('"method":"DELETE"');
  });

  test("an untrusted commenter cannot apply a verdict label", () => {
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [{ ...currentReviewGateComment, user: { login: "attacker" }, body: currentReviewGateComment.body.replace("merge-candidate", "needs-fix") }],
      checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).not.toContain('labels[]=gate:needs-fix');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:needs-fix","method":"DELETE"');
  });

  test("treats a concurrent already_exists label creation response as success", () => {
    const { result } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [currentReviewGateComment], checkRunsJson: [], statusesJson: [],
      labelCreateFailure: { label: "gate:merge-candidate", stderr: "HTTP 422: already_exists\\n" },
    });
    expect(result.status, result.stderr).toBe(0);
  });

  test("preserves existing gate:ready behavior", () => {
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [{ name: "gate:ready" }, { name: "gate:merge-candidate" }] },
      commentsJson: [currentReviewGateComment], checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).not.toContain("labels[]=gate:ready");
    expect(ghLog).toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:ready","method":"DELETE"');
  });

  test("pull_request_target reads PR metadata only through the API and rechecks the live head", () => {
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        pull_request: {
          number: 98,
          head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          body: "Fixes #97",
          labels: [{ name: "gate:ready" }],
        },
      },
      prNumber: 98,
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    const pullsReads = ghLog.split("\n").filter((line) => line.includes('"endpoint":"repos/acme/repo/pulls/98"'));
    expect(pullsReads.length).toBeGreaterThan(2);
    expect(commentLog).toContain("- PR metadata source: GitHub API");
    expect(commentLog).toContain("- auth path: GH_TOKEN -> secrets.GITHUB_TOKEN");
  });

  test("a failed live head re-check fails the run before any write", () => {
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        pull_request: { number: 98, head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Fixes #97", labels: [] },
      },
      prNumber: 98,
      blockPulls: true,
      commentsJson: [currentReviewGateComment],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status).not.toBe(0);
    expect(commentLog).toBe("");
    expect(ghLog).not.toContain('"method":"POST"');
    expect(ghLog).not.toContain('"method":"DELETE"');
    expect(ghLog).not.toContain('"method":"PATCH"');
  });

  test("stops before the second write when the PR head changes after the readiness comment", () => {
    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const nextHeadSha = "cccccccccccccccccccccccccccccccccccccccc";
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call",
      pullJson: { head: { sha: headSha }, body: "Closes #97", labels: [] },
      prNumber: 98,
      liveHeadSequence: [headSha, headSha, nextHeadSha],
      commentsJson: [currentReviewGateComment],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("## gate-readiness");
    expect(ghLog).toContain('"endpoint":"repos/acme/repo/issues/98/comments","method":"POST"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels","method":"POST"');
    expect(ghLog).not.toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:merge-candidate","method":"POST"');
    expect(result.stderr).toContain(`PR head moved from ${headSha} to ${nextHeadSha} before POST repos/acme/repo/issues/98/labels`);
  });

  test.each(["pull_request_target", "workflow_call"] as const)(
    "%s: a head that moved during evaluation skips every comment and label write",
    (eventName) => {
      const pr = { number: 98, head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Fixes #97", labels: [{ name: "gate:needs-fix" }] };
      const { result, ghLog, commentLog } = runWorkflow({
        eventName,
        eventPayload: eventName === "pull_request_target" ? { action: "opened", pull_request: pr } : undefined,
        pullJson: eventName === "workflow_call" ? pr : undefined,
        prNumber: 98,
        liveHeadSha: "cccccccccccccccccccccccccccccccccccccccc",
        commentsJson: [currentReviewGateComment],
        checkRunsJson: [],
        statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("PR head moved from aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa to cccccccccccccccccccccccccccccccccccccccc");
      expect(commentLog).toBe("");
      expect(ghLog).not.toContain('"method":"POST"');
      expect(ghLog).not.toContain('"method":"DELETE"');
      expect(ghLog).not.toContain('"method":"PATCH"');
    },
  );

  test.each([
    ["missing blocking-set", currentReviewGateComment.body.replace("blocking-set:\n", "")],
    ["missing next-action", currentReviewGateComment.body.replace(/next-action: [^\n]+\n/, "")],
    ["empty next-action", currentReviewGateComment.body.replace(/next-action: [^\n]+/, "next-action:")],
    ["unknown verdict state", currentReviewGateComment.body.replace("merge-candidate", "approved")],
  ])("a trusted verdict with %s parses as invalid and gets no label", (_case, body) => {
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [{ name: "gate:merge-candidate" }] },
      commentsJson: [{ ...currentReviewGateComment, body, created_at: "2026-09-26T20:18:26Z" }],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- latest marker parse: invalid");
    expect(commentLog).toContain("- review gate state: ungated");
    expect(commentLog).toContain("- readiness: false");
    expect(ghLog).not.toContain("labels[]=gate:");
    expect(ghLog).toContain('"endpoint":"repos/acme/repo/issues/98/labels/gate:merge-candidate","method":"DELETE"');
  });

  test("a newer malformed trusted comment supersedes the older valid verdict", () => {
    process.env.TRACER_REVIEWER_LOGINS = "reviewer";
    const newerMalformedBody = currentReviewGateComment.body
      .replace("merge-candidate", "needs-human")
      .replace("blocking-set:\n", "")
      .replace(/next-action: [^\n]+/, `next-action: ${nextActionByVerdict["needs-human"]}`);
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [
        currentReviewGateComment,
        { ...currentReviewGateComment, id: 903, body: newerMalformedBody, created_at: "2026-09-27T00:00:00Z" },
      ],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- latest marker parse: invalid");
    expect(commentLog).not.toContain("- review gate verdict: merge-candidate");
    expect(commentLog).not.toContain("- review gate verdict: needs-human");
    expect(commentLog).toContain("- readiness: false");
    expect(ghLog).not.toContain('"labels[]=gate:merge-candidate"');
    expect(ghLog).not.toContain('"labels[]=gate:needs-human"');
  });

  const laterHistoryComment = {
    ...currentReviewGateComment, id: 904, created_at: "2026-09-27T00:00:00Z",
  };
  const rebaselineComment = {
    ...laterHistoryComment, id: 905, created_at: "2026-09-28T00:00:00Z",
    body: laterHistoryComment.body.replace("review-round: 1", "review-round: 0") + "rebaseline: yes\n",
  };
  const postRebaselineComment = {
    ...laterHistoryComment, id: 906, created_at: "2026-09-29T00:00:00Z",
    body: laterHistoryComment.body.replace("review-round: 1", "review-round: 9"),
  };
  const malformedHistoryComment = {
    ...laterHistoryComment, id: 903,
    body: laterHistoryComment.body.replace("blocking-set:\n", ""),
  };
  const historicalNeedsFix = {
    ...currentReviewGateComment, created_at: "2026-09-01T10:00:00Z",
    body: `## review-gate: needs-fix\nhead-sha: ${"b".repeat(40)}\nreview-round: 0\nreviewed-files: 2\n`,
  };

  test.each([
    { scenario: "first declaration is nonzero", history: [currentReviewGateComment], round: 0 },
    { scenario: "malformed history is skipped", history: [currentReviewGateComment, malformedHistoryComment, laterHistoryComment], round: 1 },
    { scenario: "historical needs-fix predates the blocking-set requirement", history: [historicalNeedsFix, laterHistoryComment], round: 1 },
    {
      scenario: "historical needs-fix explicitly supplies an empty blocking-set",
      history: [{ ...historicalNeedsFix, body: historicalNeedsFix.body + "blocking-set:\n" }, laterHistoryComment],
      round: 0,
    },
    {
      scenario: "needs-fix omits blocking-set at the schema cutoff",
      history: [{ ...historicalNeedsFix, created_at: "2026-09-01T12:23:47Z" }, laterHistoryComment],
      round: 0,
    },
    { scenario: "rebaseline resets the round", history: [currentReviewGateComment, laterHistoryComment, rebaselineComment], round: 0 },
    {
      scenario: "history continues after a rebaseline",
      history: [currentReviewGateComment, laterHistoryComment, rebaselineComment, postRebaselineComment],
      round: 1,
    },
    {
      scenario: "rebaseline has trailing whitespace",
      history: [currentReviewGateComment, laterHistoryComment, {
        ...rebaselineComment, body: rebaselineComment.body.replace("rebaseline: yes\n", "rebaseline: yes \n"),
      }, postRebaselineComment],
      round: 1,
    },
  ])("derives the same round as verdict-cli when $scenario", ({ history, round }) => {
    const headSha = "a".repeat(40);
    const cli = spawnSync(process.execPath, [join(repoRoot, "tooling/lib/verdict-cli.ts"), "98"], {
      input: JSON.stringify(history),
      env: { ...process.env, TRACER_REVIEWER_LOGINS: "reviewer" },
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    const verdict = JSON.parse(cli.stdout);
    expect(verdict).toMatchObject({ status: "valid", verdict: "merge-candidate", headSha, reviewRound: round });

    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: headSha }, body: "Closes #97", labels: [] },
      commentsJson: [...history], checkRunsJson: [], statusesJson: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain(`- latest valid verdict: merge-candidate (head-sha: ${headSha}, review-round: ${round}, reviewed-files: 2)`);
  });

  test("selects the higher-ID trusted verdict when comment timestamps tie", () => {
    const olderValid = { ...currentReviewGateComment, id: 902 };
    const newerById = {
      ...currentReviewGateComment,
      id: 903,
      body: currentReviewGateComment.body.replace("merge-candidate", "needs-human").replace(
        "next-action: gh pr merge 98 --squash --match-head-commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        `next-action: ${nextActionByVerdict["needs-human"]}`,
      ),
    };
    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [newerById, olderValid],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- review gate verdict: needs-human");
    expect(commentLog).toContain("- latest valid verdict: needs-human (head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, review-round: 1, reviewed-files: 2)");
  });

  test("a pre-cutoff trusted verdict missing blocking-set parses as valid", () => {
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [{
        ...currentReviewGateComment,
        body: currentReviewGateComment.body.replace("blocking-set:\n", ""),
        created_at: "2026-01-02T00:00:00Z",
      }],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- latest marker parse: valid");
    expect(commentLog).toContain("- review gate verdict: merge-candidate");
    expect(commentLog).toContain("- readiness: true");
    expect(ghLog).toContain('"labels[]=gate:merge-candidate"');
  });

  test.each([
    ["invalid next action", currentReviewGateComment.body.replace(/next-action: [^\n]+/, "next-action: nonsense")],
    ["empty needs-fix blocking set", currentReviewGateComment.body.replace("merge-candidate", "needs-fix").replace("next-action: gh pr merge 98 --squash --match-head-commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", `next-action: ${nextActionByVerdict["needs-fix"]}`)],
  ])("does not authorize any label for a verdict with %s", (_case, body) => {
    process.env.TRACER_REVIEWER_LOGINS = "reviewer";
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call", prNumber: 98,
      pullJson: { head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: "Closes #97", labels: [] },
      commentsJson: [{ ...currentReviewGateComment, body, created_at: "2026-09-26T20:18:26Z" }],
      checkRunsJson: [], statusesJson: [{ context: "ci", state: "success", created_at: "2026-01-03T00:00:00Z" }],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- latest marker parse: invalid");
    expect(ghLog).not.toContain("labels[]=gate:");
  });

  test("workflow_call still uses the PR endpoint when no event payload is available", () => {
    const { result, ghLog } = runWorkflow({
      eventName: "workflow_call",
      prNumber: 98,
      pullJson: {
        head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        body: "Fixes #97",
        labels: [{ name: "gate:ready" }],
      },
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(ghLog).toContain("/pulls/98");
  });

  test("workflow_call reports the failing gh api invocation without leaking response bodies", () => {
    const { result, ghLog, commentLog } = runWorkflow({
      eventName: "workflow_call",
      prNumber: 98,
      pullJson: {
        head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        body: "Fixes #97",
        labels: [{ name: "gate:ready" }],
      },
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [],
      failure: {
        endpointIncludes: "/pulls/98",
        stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
        exitCode: 1,
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gate-readiness: gh api GET repos/acme/repo/pulls/98 failed (http=403, exit=1)");
    expect(result.stderr).not.toContain("Resource not accessible by integration");
    expect(result.stderr).not.toContain("token");
    expect(result.stdout).not.toContain("token");
    expect(result.stdout).not.toContain("forbidden body");
    expect(ghLog).toContain("/pulls/98");
    expect(commentLog).toBe("");
  });

  test("a superseded failed rerun cannot override a newer success", () => {
    const { result, commentLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        pull_request: {
          number: 98,
          head: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          body: "Fixes #97",
          labels: [],
        },
      },
      prNumber: 98,
      commentsJson: [currentReviewGateComment],
      checkRunsJson: [
        {
          id: 1,
          name: "build",
          app: { slug: "github-actions" },
          status: "completed",
          conclusion: "failure",
          run_started_at: "2026-01-05T00:00:00Z",
          started_at: "2026-01-05T00:00:00Z",
          completed_at: "2026-01-07T00:00:00Z",
        },
        {
          id: 2,
          name: "build",
          app: { slug: "github-actions" },
          status: "completed",
          conclusion: "success",
          run_started_at: "2026-01-06T00:00:00Z",
          started_at: "2026-01-06T00:00:00Z",
          completed_at: "2026-01-06T00:05:00Z",
        },
        {
          id: 3,
          name: "gate-readiness",
          app: { slug: "github-actions" },
          status: "completed",
          conclusion: "failure",
          run_started_at: "2026-01-06T01:00:00Z",
          started_at: "2026-01-06T01:00:00Z",
          completed_at: "2026-01-06T01:01:00Z",
        },
      ],
      statusesJson: [
        {
          context: "ci",
          state: "success",
          created_at: "2026-01-06T00:06:00Z",
        },
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- current-head check evidence: passed");
    expect(commentLog).toContain("- readiness: true");
    expect(commentLog).not.toContain("ready: false");
  });

  test.each([
    ["absent", [], "absent"],
    ["pending push-triggered run", [{ id: 21, name: "inkode.yml", app: { slug: "github-actions" }, event: "push", status: "in_progress", check_suite: { pull_requests: [] } }], "pending"],
    ["failed push-triggered Corby PR #16 run", [{ id: 22, name: "inkode.yml", app: { slug: "github-actions" }, event: "push", status: "completed", conclusion: "failure", check_suite: { pull_requests: [] } }], "failed/cancelled"],
    ["cancelled push-triggered run", [{ id: 23, name: "inkode.yml", app: { slug: "github-actions" }, event: "push", status: "completed", conclusion: "cancelled", check_suite: { pull_requests: [] } }], "failed/cancelled"],
    ["successful push-triggered run", [{ id: 24, name: "inkode.yml", app: { slug: "github-actions" }, event: "push", status: "completed", conclusion: "success", check_suite: { pull_requests: [] } }], "passed"],
    ["pull-request-triggered run", [{ id: 25, name: "build", app: { slug: "github-actions" }, event: "pull_request", status: "completed", conclusion: "success", check_suite: { pull_requests: [{ number: 98 }] } }], "passed"],
    ["run for another SHA", [{ id: 26, name: "inkode.yml", app: { slug: "github-actions" }, event: "push", head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", status: "completed", conclusion: "failure", check_suite: { pull_requests: [] } }], "absent"],
  ] as const)("classifies exact-head check evidence as %s", (_case, checkRunsJson, expected) => {
    const reviewedHeadSha = "68109ff6d980ff035beee9b40a4e9058ec01d41d";
    const { result, commentLog, ghLog } = runWorkflow({
      eventName: "workflow_call",
      prNumber: 98,
      pullJson: { head: { sha: reviewedHeadSha }, body: "Closes #96", labels: [] },
      commentsJson: [],
      checkRunsJson: [...checkRunsJson],
      statusesJson: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain(`- head-sha: ${reviewedHeadSha}`);
    expect(commentLog).toContain(`- current-head check evidence: ${expected}`);
    const completedRunCount = expected === "absent" ? "0/0" : expected === "pending" ? "0/1" : "1/1";
    expect(commentLog).toContain(`- check runs: ${completedRunCount} completed`);
    expect(ghLog).toContain(`repos/acme/repo/commits/${reviewedHeadSha}/check-runs`);
    if (expected === "failed/cancelled") {
      expect(commentLog).toContain("check run inkode.yml completed with conclusion");
      expect(commentLog).not.toContain("no completed check runs or commit statuses found");
    }
    if (expected === "absent") {
      expect(commentLog).toContain("no completed check runs or commit statuses found");
    }
  });

  test.each([
    ["pending", "pending"],
    ["failure", "failed/cancelled"],
    ["error", "failed/cancelled"],
    ["success", "passed"],
  ] as const)("classifies current-head commit status %s as %s", (state, expected) => {
    const { result, commentLog } = runWorkflow({
      eventName: "workflow_call",
      prNumber: 98,
      pullJson: { head: { sha: "a".repeat(40) }, body: "Closes #96", labels: [] },
      commentsJson: [],
      checkRunsJson: [],
      statusesJson: [{ context: "ci", state, created_at: "2026-01-03T00:00:00Z" }],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain(`- current-head check evidence: ${expected}`);
  });

  test("same-name check runs from distinct apps stay separate", () => {
    const { result, commentLog } = runWorkflow({
      eventName: "pull_request_target",
      eventPayload: {
        pull_request: {
          number: 98,
          head: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
          body: "Fixes #97",
          labels: [],
        },
      },
      prNumber: 98,
      commentsJson: [
        {
          user: { login: "reviewer" },
          body: "## review-gate: merge-candidate\nhead-sha: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nreview-round: 1\nreviewed-files: 2\nblocking-set:\nnext-action: gh pr view 98\n",
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
      checkRunsJson: [
        {
          id: 11,
          name: "build",
          app: { slug: "actions/first" },
          status: "completed",
          conclusion: "failure",
          run_started_at: "2026-01-04T00:00:00Z",
          started_at: "2026-01-04T00:00:00Z",
          completed_at: "2026-01-04T00:02:00Z",
        },
        {
          id: 12,
          name: "build",
          app: { slug: "actions/second" },
          status: "completed",
          conclusion: "success",
          run_started_at: "2026-01-05T00:00:00Z",
          started_at: "2026-01-05T00:00:00Z",
          completed_at: "2026-01-05T00:01:00Z",
        },
        {
          id: 13,
          name: "gate-readiness",
          app: { slug: "github-actions" },
          status: "completed",
          conclusion: "failure",
          run_started_at: "2026-01-06T01:00:00Z",
          started_at: "2026-01-06T01:00:00Z",
          completed_at: "2026-01-06T01:01:00Z",
        },
      ],
      statusesJson: [
        {
          context: "ci",
          state: "success",
          created_at: "2026-01-05T00:03:00Z",
        },
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(commentLog).toContain("- readiness: false");
  });

  test("Review Gate evidence instructions discover failed push-only runs on the reviewed SHA", async () => {
    const reviewedHeadSha = "68109ff6d980ff035beee9b40a4e9058ec01d41d";
    const requests: string[] = [];
    const evidence = await acquireReviewGateEvidence(repoOwner, corbyRepository, reviewedHeadSha, async (endpoint) => {
      requests.push(endpoint);
      return endpoint.includes("/check-runs?")
        ? [{
          check_runs: [{
            id: 16,
            name: "inkode.yml",
            head_sha: reviewedHeadSha,
            event: "push",
            status: "completed",
            conclusion: "failure",
          }],
        }]
        : [[]];
    });

    const normalizedPrompt = reviewGatePrompt.replace(/\s+/g, " ");
    expect(normalizedPrompt).toContain("tooling/review-gate-evidence.ts");
    expect(normalizedPrompt).toContain("GET /repos/<owner>/<repo>/commits/<head_sha>/check-runs");
    expect(normalizedPrompt).toContain("GET /repos/<owner>/<repo>/commits/<head_sha>/statuses");
    expect(normalizedPrompt).toContain("Do not rely solely on workflow-run lookups restricted to `pull_request` events");
    expect(normalizedPrompt).toContain("Record whether current-head evidence is absent, pending, failed/cancelled,");
    expect(normalizedPrompt).toContain("Immediately before publishing, re-fetch the live PR head SHA and comments");
    expect(normalizedPrompt).toContain("do not post another verdict or any GitHub comment");
    expect(normalizedPrompt).toContain("whose sole blocking target is `PR body`");
    const normalizedContract = verdictContract.replace(/\s+/g, " ");
    expect(normalizedContract).toContain("A conforming verdict");
    expect(normalizedContract).toContain("live head suppresses any second verdict or GitHub comment");
    expect(normalizedContract).toContain("state, SHA, and permalink");
    expect(normalizedContract).toContain("whose sole blocking target is `PR body`");
    expect(normalizedPrompt).toContain("rebaseline-reason:");
    expect(normalizedPrompt).toContain("Ordinary round-0 rebaselines after a late-created or materially amended binding issue do not require this operator-only field");
    expect(normalizedContract).toContain("exact non-empty single-line operator-provided reason, at most 500 characters, required only for an explicit same-head operator override");
    expect(normalizedContract).toContain("automatic round-0 issue-scope rebaselines");
    expect(requests).toEqual([
      `/repos/${repoOwner}/${corbyRepository}/commits/${reviewedHeadSha}/check-runs?per_page=100`,
      `/repos/${repoOwner}/${corbyRepository}/commits/${reviewedHeadSha}/statuses?per_page=100`,
    ]);
    expect(evidence.check_runs).toHaveLength(1);
    expect(evidence.check_runs[0].event).toBe("push");
    expect(evidence.state).toBe("failed/cancelled");
    expect(evidence.state).not.toBe("absent");
  });
});
