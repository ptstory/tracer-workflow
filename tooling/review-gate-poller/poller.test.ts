import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatPrBodyCorrectionRecord } from "../lib/pr-body-correction-record";
import { identityKey, verdictRecordIdentity } from "../lib/review-record-identity";
import { gateVerdictKey } from "../lib/review-gate-eligibility";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultGitHeadSha = "9999999999999999999999999999999999999999";

type Harness = {
  root: string;
  binDir: string;
  statePath: string;
  workdir: string;
  ghLog: string;
  workerLog: string;
  comparisonJson: string;
};

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "review-gate-poller-"));
  const binDir = join(root, "bin");
  const workdir = join(root, "workdir");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  writeFileSync(join(root, "gh.log"), "", "utf8");
  writeFileSync(join(root, "worker.log"), "", "utf8");
  writeFileSync(join(root, "compare.json"), JSON.stringify([{ status: "ahead", ahead_by: 1, files: [{ filename: "src/api.ts" }] }]), "utf8");

  return {
    root,
    binDir,
    workdir,
    statePath: join(root, "state.json"),
    ghLog: join(root, "gh.log"),
    workerLog: join(root, "worker.log"),
    comparisonJson: join(root, "compare.json"),
  };
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function writeGhStub(h: Harness, listJson: string, viewJson: string): void {
  writeExecutable(
    join(h.binDir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, subcmd, ...args] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(h.ghLog)}, process.argv.slice(2).join(" ") + "\\n");
if (cmd === "pr" && subcmd === "list") {
  process.stdout.write(${JSON.stringify(listJson)});
} else if (cmd === "pr" && subcmd === "view") {
  const details = JSON.parse(${JSON.stringify(viewJson)});
  const prs = JSON.parse(${JSON.stringify(listJson)});
  const pr = prs.find((item) => item.number === Number(args[0]));
  const targetHeadPath = ${JSON.stringify(join(h.workdir, "target-head"))};
  const headRefOid = fs.existsSync(targetHeadPath) ? fs.readFileSync(targetHeadPath, "utf8").trim() : pr.headRefOid;
  const withComments = args.some((arg) => arg.startsWith("labels,headRefOid,comments"));
  if (args[0] === "26" && withComments && fs.existsSync(${JSON.stringify(join(h.workdir, "disposition.json"))})) {
    const posted = JSON.parse(fs.readFileSync(${JSON.stringify(join(h.workdir, "disposition.json"))}, "utf8"));
    details.comments.push(...(Array.isArray(posted) ? posted : [posted]));
  }
  if (withComments && fs.existsSync(${JSON.stringify(join(h.workdir, "pr-body"))})) {
    details.body = fs.readFileSync(${JSON.stringify(join(h.workdir, "pr-body"))}, "utf8");
  }
  process.stdout.write(JSON.stringify({ ...details, headRefOid, labels: details.labels ?? [{ name: "gate:needs-fix" }] }));
} else if (cmd === "api" && subcmd === "user") {
  process.stdout.write("ptstory\\n");
} else if (cmd === "api" && subcmd.includes("/issues/") && subcmd.includes("/comments")) {
  const comments = JSON.parse(${JSON.stringify(viewJson)}).comments ?? [];
  process.stdout.write(JSON.stringify([comments.map((comment) => ({ id: comment.id, user: comment.author, body: comment.body, created_at: comment.createdAt, updated_at: comment.updatedAt, ...(comment.url ? { html_url: comment.url } : {}) }))]));
} else if (cmd === "api" && subcmd.includes("/pulls/") && subcmd.endsWith("/comments")) {
  const inlineComments = JSON.parse(${JSON.stringify(viewJson)}).inlineComments ?? [];
  process.stdout.write(JSON.stringify([inlineComments]));
} else if (cmd === "api" && subcmd.includes("/compare/")) {
  const [baseSha, headSha] = subcmd.split("/compare/")[1].split("...");
  const comparison = JSON.parse(fs.readFileSync(${JSON.stringify(h.comparisonJson)}, "utf8"));
  process.stdout.write(JSON.stringify(comparison));
} else {
  process.stderr.write("unexpected gh args: " + process.argv.slice(2).join(" ") + "\\n");
  process.exit(64);
}
`,
  );
}

function writeHarnessStub(
  h: Harness,
  body: string,
  exitCode = 0,
  verifiedProgress = exitCode === 0,
  executableName = "codex",
): void {
  writeExecutable(
    join(h.binDir, executableName),
    `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${h.workerLog}"
${body}
if [ "${verifiedProgress}" = "true" ]; then
  : > "${h.workdir}/finished"
  printf '%s\\n' '2222222222222222222222222222222222222222' > "${h.workdir}/target-head"
fi
exit ${exitCode}
`,
  );
}

function writeGitStub(h: Harness, headSha: string, resultingSha = headSha, initialSha = headSha): void {
  writeExecutable(
    join(h.binDir, "git"),
    `#!/bin/sh
set -eu
case "$1 $2" in
  "rev-parse HEAD")
    if [ -f "${h.workdir}/finished" ]; then
      printf '%s\n' '${resultingSha}'
    else
      printf '%s\n' '${initialSha}'
    fi
    ;;
  *)
    printf 'unexpected git args: %s\n' "$*" >&2
    exit 64
    ;;
esac
`,
  );
}

function runPoller(h: Harness, extraEnv: Record<string, string> = {}) {
  return spawnSync("bun", ["tooling/review-gate-poller/poller.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${h.binDir}:${process.env.PATH ?? ""}`,
      RG_REPO: "acme/repo",
      TRACER_REVIEWER_LOGINS: "review-bot",
      RG_STATE_PATH: h.statePath,
      RG_WORKDIR: h.workdir,
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

function readState(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeInProgressState(h: Harness, prNumber: number, headSha: string, lastAttemptAt: number): void {
  writeFileSync(
    h.statePath,
    JSON.stringify(
      {
        [prNumber]: {
          headSha,
          status: "in-progress",
          attempts: 1,
          createdAt: lastAttemptAt,
          lastAttemptAt,
          updatedAt: lastAttemptAt,
          nextRetryAt: null,
          exitCode: null,
          error: null,
          resultingSha: null,
        },
      },
      null,
      2,
    ),
  );
}

describe("tooling/review-gate-poller/poller.ts", () => {
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness();
    writeGitStub(harness, defaultGitHeadSha, defaultGitHeadSha, "8888888888888888888888888888888888888888");
  });

  afterEach(() => {
    rmSync(harness.root, { recursive: true, force: true });
  });

  test("fails closed when reviewer allowlist is unset", () => {
    const result = runPoller(harness, { TRACER_REVIEWER_LOGINS: "" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("TRACER_REVIEWER_LOGINS must contain at least one reviewer login");
    expect(readFileSync(harness.ghLog, "utf8")).toBe("");
  });

  test("writes durable in-progress state before launching the configured harness", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 11, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/11\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeHarnessStub(
      harness,
      `touch "${harness.workdir}/finished"
if ! [ -f "${harness.statePath}" ]; then
  printf 'state missing before harness launch\n' >&2
  exit 91
fi
state=$(cat "${harness.statePath}")
case "$state" in
  *aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa* ) : ;;
  *)
    printf 'state did not contain the active head before harness launch: %s\n' "$state" >&2
    exit 92
    ;;
esac
case "$state" in
  *in-progress* ) : ;;
  *)
    printf 'state was not marked in-progress before harness launch: %s\n' "$state" >&2
    exit 93
    ;;
esac
`,
      0,
    );

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      11: expect.objectContaining({
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        status: "completed",
        attempts: 1,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });

  test("does not launch a fix pass for needs-human even when the SHA is current", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 13, headRefOid: "cccccccccccccccccccccccccccccccccccccccc" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-human\nhead-sha: cccccccccccccccccccccccccccccccccccccccc\nreview-round: 1\nreviewed-files: 2\nblocking-set:\nnext-action: gh pr view 13 --web\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeHarnessStub(harness, `printf 'unexpected launch\n' >&2`, 91);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(existsSync(harness.statePath)).toBe(false);
    expect(readFileSync(harness.ghLog, "utf8")).toContain("labels,headRefOid");
  });

  test("persists state even when the configured harness exits nonzero", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 12, headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/12\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeHarnessStub(harness, `printf 'boom\n' >&2`, 37, false);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      12: expect.objectContaining({
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        status: "failed",
        attempts: 1,
        exitCode: 37,
        error: "boom",
      }),
    });
  });

  test("fails closed on invalid RG_HARNESS_COMMAND before dispatching", () => {
    const result = runPoller(harness, { RG_HARNESS_COMMAND: "codex exec" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("RG_HARNESS_COMMAND");
    expect(readFileSync(harness.ghLog, "utf8")).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(existsSync(harness.statePath)).toBe(false);
  });

  test("uses the configured executable and args for fix dispatch", () => {
    const headSha = "1212121212121212121212121212121212121212";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 30, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/30\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `touch "${harness.workdir}/progress"`, 0, true, "custom-harness");

    const result = runPoller(harness, {
      RG_HARNESS_COMMAND: JSON.stringify(["custom-harness", "run", "--non-interactive", "--flag"]),
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const invocation = readFileSync(harness.workerLog, "utf8");
    expect(invocation.startsWith("run --non-interactive --flag ")).toBe(true);
    expect(invocation).toContain("needs-fix");
    expect(readState(harness.statePath)).toEqual({
      30: expect.objectContaining({ status: "completed", attempts: 1 }),
    });
  });

  test("stops durably when the configured harness executable is unavailable", () => {
    const headSha = "3131313131313131313131313131313131313131";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 31, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/31\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );

    const env = {
      RG_NOW_MS: "100000",
      RG_HARNESS_COMMAND: JSON.stringify(["missing-harness-for-test", "exec"]),
    };
    const result = runPoller(harness, env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unavailable");
    expect(readState(harness.statePath)).toEqual({
      31: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: null,
        nextRetryAt: null,
        error: expect.stringContaining("unavailable"),
      }),
    });
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");

    const second = runPoller(harness, { ...env, RG_NOW_MS: "999999" });
    expect(second.status).toBe(0);
    expect(readState(harness.statePath)).toEqual({
      31: expect.objectContaining({
        status: "escalated",
        attempts: 1,
        error: expect.stringContaining("unavailable"),
      }),
    });
  });

  test("stops durably when the configured harness reports an auth failure", () => {
    const headSha = "3232323232323232323232323232323232323232";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 32, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/32\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `printf 'Not logged in. Please run codex login.\\n' >&2`, 1, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("auth");
    expect(readState(harness.statePath)).toEqual({
      32: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: 1,
        nextRetryAt: null,
        error: expect.stringContaining("auth"),
      }),
    });
    expect(readFileSync(harness.workerLog, "utf8").trim().split("\n")).toHaveLength(1);

    const second = runPoller(harness, { RG_NOW_MS: "999999" });
    expect(second.status).toBe(0);
    expect(readFileSync(harness.workerLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("stops durably when the configured harness reports plan usage exhaustion", () => {
    const headSha = "3333333333333333333333333333333333333333";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 33, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/33\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `printf 'You have hit your usage limit for this plan.\\n' >&2`, 1, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage");
    expect(readState(harness.statePath)).toEqual({
      33: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: 1,
        nextRetryAt: null,
        error: expect.stringContaining("usage"),
      }),
    });
    const invocation = readFileSync(harness.workerLog, "utf8");
    expect(invocation.trim().split("\n")).toHaveLength(1);
    expect(invocation.toLowerCase()).not.toContain("opencode");
  });

  test("redacts credential markers from terminal failure state and logs", () => {
    const headSha = "4141414141414141414141414141414141414141";
    const syntheticMarker = ["SYNTHETIC", "CREDENTIAL", "MARKER", "7F3D"].join("_");
    writeGhStub(
      harness,
      JSON.stringify([{ number: 41, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/41\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `printf 'HTTP 401 Unauthorized: Authorization: Bearer %s\\n' '${syntheticMarker}' >&2`, 1, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });
    const stateText = readFileSync(harness.statePath, "utf8");

    expect(result.status).toBe(1);
    expect(stateText).toContain("harness-auth");
    expect(stateText).toContain("authentication failure");
    expect(stateText).not.toContain(syntheticMarker);
    expect(result.stderr).toContain("authentication failure");
    expect(result.stderr).not.toContain(syntheticMarker);
    expect(result.stdout).not.toContain(syntheticMarker);
  });

  test("stops durably on structured usage exhaustion without relaunching after backoff", () => {
    const headSha = "4242424242424242424242424242424242424242";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 42, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/42\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `printf '%s\\n' '{"type":"error","error":{"type":"usage_limit_reached"}}' >&2`, 1, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage");
    expect(readState(harness.statePath)).toEqual({
      42: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: 1,
        nextRetryAt: null,
        error: expect.stringContaining("usage_limit_reached"),
      }),
    });
    const invocationCount = readFileSync(harness.workerLog, "utf8").trim().split("\n").length;

    const rerun = runPoller(harness, { RG_NOW_MS: "999999999" });
    expect(rerun.status).toBe(0);
    expect(readFileSync(harness.workerLog, "utf8").trim().split("\n")).toHaveLength(invocationCount);
    expect(readState(harness.statePath)).toEqual({
      42: expect.objectContaining({ status: "escalated", attempts: 1 }),
    });
  });

  test("keeps a generic harness failure retryable on PR #401 and PR #429", () => {
    for (const prNumber of [401, 429]) {
      const headSha = `${prNumber}`.padEnd(40, "1");
      writeGhStub(
        harness,
        JSON.stringify([{ number: prNumber, headRefOid: headSha }]),
        JSON.stringify({
          comments: [{
            author: { login: "review-bot" },
            body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/${prNumber}\n`,
            createdAt: "2026-01-01T00:00:00Z",
          }],
        }),
      );
      writeHarnessStub(harness, `printf 'temporary worker failure\\n' >&2`, 1, false);

      const result = runPoller(harness, { RG_NOW_MS: "100000" });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      const record = (readState(harness.statePath) as Record<string, { headSha: string; status: string; attempts: number; exitCode: number | null; nextRetryAt: number | null }>)[String(prNumber)];
      expect(record).toEqual(
        expect.objectContaining({ headSha, status: "failed", attempts: 1, exitCode: 1 }),
      );
      expect(record.nextRetryAt).toBeGreaterThan(100000);
    }
  });

  test("stops durably on pretty-printed structured usage exhaustion without relaunching", () => {
    const headSha = "4343434343434343434343434343434343434343";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 43, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/43\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(
      harness,
      `printf '%s\\n' '{' '"error": {' '"code": "insufficient_quota"' '}' '}' >&2`,
      1,
      false,
    );

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage");
    expect(readState(harness.statePath)).toEqual({
      43: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: 1,
        nextRetryAt: null,
        error: expect.stringContaining("insufficient_quota"),
      }),
    });

    const rerun = runPoller(harness, { RG_NOW_MS: "999999999" });
    expect(rerun.status).toBe(0);
    expect(readFileSync(harness.workerLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("stops durably on a line-delimited structured usage error", () => {
    const headSha = "4444444444444444444444444444444444444444";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 44, headRefOid: headSha }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/44\n`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(
      harness,
      `printf '%s\\n' 'worker starting' '{"error":{"code":"insufficient_quota"}}' >&2`,
      1,
      false,
    );

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage");
    expect(readState(harness.statePath)).toEqual({
      44: expect.objectContaining({
        headSha,
        status: "escalated",
        attempts: 1,
        exitCode: 1,
        nextRetryAt: null,
        error: expect.stringContaining("insufficient_quota"),
      }),
    });
  });

  test("ignores a trusted inline review comment instead of treating it as a gate verdict", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 14, headRefOid: "dddddddddddddddddddddddddddddddddddddddd" }]),
      JSON.stringify({
        comments: [],
        inlineComments: [{
          user: { login: "review-bot" },
          body: "## review-gate: needs-fix\nhead-sha: dddddddddddddddddddddddddddddddddddddddd\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/14\n",
          created_at: "2026-01-01T00:00:00Z",
        }],
      }),
    );

    writeHarnessStub(harness, `printf 'unexpected launch\\n' >&2`, 91);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(existsSync(harness.statePath)).toBe(false);
    expect(readFileSync(harness.ghLog, "utf8")).toContain("repos/acme/repo/pulls/14/comments --paginate --slurp");
  });

  test("sanitizes noisy stderr to a single line", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 16, headRefOid: "ffffffffffffffffffffffffffffffffffffffff" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: ffffffffffffffffffffffffffffffffffffffff\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/16\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeHarnessStub(harness, `printf 'boom\nstack trace\nmore noise\n' >&2`, 37, false);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      16: expect.objectContaining({
        status: "failed",
        exitCode: 37,
        error: "boom",
      }),
    });
    const stored = readState(harness.statePath) as Record<string, { error: string }>;
    expect(stored["16"].error).not.toContain("\n");
  });

  test("marks a successful fix pass completed only after the GitHub PR head advances", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 17, headRefOid: "1111111111111111111111111111111111111111" }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: "## review-gate: needs-fix\nhead-sha: 1111111111111111111111111111111111111111\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/17\n",
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );

    writeHarnessStub(harness, `touch "${harness.workdir}/progress"`, 0);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const workerPrompt = readFileSync(harness.workerLog, "utf8");
    expect(workerPrompt.startsWith("exec ")).toBe(true);
    expect(workerPrompt).toContain("apply from-pr-review to the fix-now findings");
    expect(workerPrompt).not.toContain("receiving-code-review");
    expect(readState(harness.statePath)).toEqual({
      17: expect.objectContaining({
        headSha: "1111111111111111111111111111111111111111",
        status: "completed",
        attempts: 1,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });

  test("completes a disposition-only pass at the unchanged PR head when verified dispositions exist", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 26, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/26\n\n### Standards\n- **[high] [fix-now] `src/api.ts` (review finding)** — Existing blocking finding requires a tracked disposition.\n",
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `node -e 'const fs=require("node:fs");fs.writeFileSync("${harness.workdir}/disposition.json", JSON.stringify({author:{login:"ptstory"},createdAt:"2026-01-02T00:00:00Z",body:${JSON.stringify(`PR: acme/repo#26\nhead SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n\nDisposition ledger:\nthread 1 | src/api.ts | finding: Existing blocking finding requires a tracked disposition. | severity: high | disposition: defer | reasoning: non-blocking | left open: tracked\n\nNext action: review-gate https://github.com/acme/repo/pull/26`)} }))'`, 0, false);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      26: expect.objectContaining({ status: "completed", exitCode: null }),
    });
  });

  test("rejects unrelated same-file disposition evidence for a different blocker", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 28, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({ comments: [{
        author: { login: "review-bot" },
        body: `## review-gate: needs-fix
head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
review-round: 0
reviewed-files: 1
blocking-set: src/api.ts
next-action: from-pr-review https://github.com/acme/repo/pull/28

### Standards
- **[high] [fix-now] \`src/api.ts\` (authorization check)** — Protect this write path from untrusted access.
- **[high] [fix-now] \`src/api.ts\` (input validation)** — Reject malformed request values.
`,
        createdAt: "2026-01-01T00:00:00Z",
      }] }),
    );
    writeHarnessStub(harness, `node -e 'const fs=require("node:fs");fs.writeFileSync("${harness.workdir}/disposition.json", JSON.stringify({author:{login:"ptstory"},createdAt:"2026-01-02T00:00:00Z",body:${JSON.stringify(`PR: acme/repo#28
head SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

Disposition ledger:
thread 1 | src/api.ts | finding: Protect this write path from untrusted access. | severity: high | disposition: defer | reasoning: tracked separately | left open: tracked
thread 2 | src/api.ts | finding: unrelated finding | severity: high | disposition: defer | reasoning: tracked separately | left open: tracked

Next action: review-gate https://github.com/acme/repo/pull/28`)} }))'`, 0, false);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      28: expect.objectContaining({ status: "failed", exitCode: 0, error: "no-progress" }),
    });
  });

  test.each([
    {
      name: "an unparseable finding on another blocking path",
      blockingSet: "src/api.ts, src/db.ts",
      findings: "- **[high] [fix-now] `src/api.ts` (input validation)** — Reject invalid values.\n- **[high] [fix-now] `src/db.ts` (authentication): Require an authenticated caller.\n  Additional context for the finding.",
      ledger: "thread 1 | src/api.ts | finding: Reject invalid values. | severity: high | disposition: defer | reasoning: tracked | left open: tracked",
    },
    {
      name: "an unparseable second finding on the same path",
      blockingSet: "src/api.ts",
      findings: "- **[high] [fix-now] `src/api.ts` (input validation)** — Reject invalid values.\n- **[high] [fix-now] `src/api.ts` (authentication): Require an authenticated caller.\n  Additional context for the finding.",
      ledger: "thread 1 | src/api.ts | finding: Reject invalid values. | severity: high | disposition: defer | reasoning: tracked | left open: tracked",
    },
  ])("fails closed with no-progress for $name", ({ blockingSet, findings, ledger }) => {
    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 29, headRefOid: headSha }]),
      JSON.stringify({ comments: [{
        author: { login: "review-bot" },
        body: `## review-gate: needs-fix\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: ${blockingSet}\nnext-action: from-pr-review https://github.com/acme/repo/pull/29\n\n### Standards\n${findings}\n`,
        createdAt: "2026-01-01T00:00:00Z",
      }] }),
    );
    writeHarnessStub(harness, `node -e 'const fs=require("node:fs");fs.writeFileSync("${harness.workdir}/disposition.json", JSON.stringify({author:{login:"ptstory"},createdAt:"2026-01-02T00:00:00Z",body:${JSON.stringify(`PR: acme/repo#29\nhead SHA (before → after): ${headSha} → ${headSha}\n\nDisposition ledger:\n${ledger}\n\nNext action: review-gate https://github.com/acme/repo/pull/29`)} }))'`, 0, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      29: expect.objectContaining({
        headSha,
        status: "failed",
        attempts: 1,
        exitCode: 0,
        error: "no-progress",
        nextRetryAt: 160000,
      }),
    });
  });

  describe("same-head PR-body correction", () => {
    const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const trustedUrl = "https://github.com/acme/repo/pull/26#issuecomment-1";
    const untrustedUrl = "https://github.com/acme/repo/pull/26#issuecomment-2";
    const correctionUrl = "https://github.com/acme/repo/pull/26#issuecomment-30";
    const beforeBody = "Evidence head: <stale> & old";
    const afterBody = "Evidence head: <fresh> & new";
    const verdictBody = `## review-gate: needs-fix\nhead-sha: ${head}\nreview-round: 0\nreviewed-files: 1\nblocking-set: PR body\nnext-action: from-pr-review https://github.com/acme/repo/pull/26\n\n### Spec\n- **[high] [fix-now] PR body (evidence)** — Evidence SHA is stale.\n`;
    const trustedVerdict = { author: { login: "review-bot" }, createdAt: "2026-01-01T00:00:00Z", url: trustedUrl, body: verdictBody };
    const untrustedVerdict = { author: { login: "mallory" }, createdAt: "2026-01-01T00:00:00Z", url: untrustedUrl, body: verdictBody };

    const ledgerRow = (verdictUrl: string) => `  gate ${verdictUrl}#finding-1 | PR body | finding: Evidence SHA is stale. | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body ${correctionUrl}`;
    // The complete handoff shape from skills/from-pr-review/references/handoff-shape.md.
    const fullHandoff = (verdictUrl: string) => [
      "PR: acme/repo#26",
      `head SHA (before → after): ${head} → ${head}`,
      "base: main",
      "",
      "Disposition ledger:",
      ledgerRow(verdictUrl),
      "",
      "Local evidence (bundle, not a readiness claim):",
      "  bun test → 12 pass, 0 fail",
      "  bun run typecheck → exit 0",
      "",
      `Check-run gate (head SHA ${head}):`,
      "  test : success",
      "  required-all-green: true",
      "  Readiness evidence path: available",
      "",
      "Follow-up issues created: none",
      "",
      "Readiness: blocked-on: current-head needs-fix verdict; fresh review after verified PR-body correction",
      "",
      "Next action: review-gate-autosend https://github.com/acme/repo/pull/26",
    ].join("\n");

    function stage(
      citedVerdict: typeof trustedVerdict,
      liveBody = afterBody,
      options: { actualBeforeBody?: string; claimedBeforeBody?: string; handoff?: string } = {},
    ): void {
      writeGhStub(
        harness,
        JSON.stringify([{ number: 26, headRefOid: head }]),
        JSON.stringify({ body: options.actualBeforeBody ?? beforeBody, comments: [trustedVerdict, untrustedVerdict] }),
      );
      const record = formatPrBodyCorrectionRecord({
        headSha: head,
        verdictIdentity: identityKey(verdictRecordIdentity(citedVerdict, head)),
        verdictUrl: citedVerdict.url,
        actor: "ptstory",
        beforeBody: options.claimedBeforeBody ?? beforeBody,
        afterBody,
      });
      const handoff = options.handoff ?? `PR: acme/repo#26\nhead SHA (before → after): ${head} → ${head}\n\nDisposition ledger:\ngate ${citedVerdict.url}#finding-1 | PR body | finding: Evidence SHA is stale. | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body ${correctionUrl}\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/26`;
      writeFileSync(join(harness.workdir, "staged-disposition.json"), JSON.stringify([
        { author: { login: "ptstory" }, createdAt: "2026-01-02T00:00:00Z", url: correctionUrl, body: record },
        { author: { login: "ptstory" }, createdAt: "2026-01-02T00:00:01Z", body: handoff },
      ]), "utf8");
      writeFileSync(join(harness.workdir, "staged-pr-body"), liveBody, "utf8");
      writeHarnessStub(harness, `cp "${harness.workdir}/staged-disposition.json" "${harness.workdir}/disposition.json"\ncp "${harness.workdir}/staged-pr-body" "${harness.workdir}/pr-body"`, 0, false);
    }

    test("completes when the record cites the dispatched trusted verdict and matches the live PR body", () => {
      stage(trustedVerdict);
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readFileSync(harness.ghLog, "utf8")).toContain("labels,headRefOid,comments,body");
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "completed" }) });
    });

    test("rejects a record that substitutes an untrusted verdict for the dispatched one", () => {
      stage(untrustedVerdict);
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "failed", error: "no-progress" }) });
    });

    test("rejects a record whose corrected snapshot does not match the live PR body", () => {
      stage(trustedVerdict, "Evidence head: something else");
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "failed", error: "no-progress" }) });
    });

    test("rejects an invented before snapshot with recomputed hashes when the actual PR body never changed", () => {
      // Gate 329 round-2 reproduction: the actual body is already the "after" text before the pass
      // and stays identical through it, while the record claims a different previous body.
      stage(trustedVerdict, afterBody, { actualBeforeBody: afterBody, claimedBeforeBody: "Evidence head: <invented> & never live" });
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readFileSync(harness.ghLog, "utf8")).toMatch(/pr view 26 --repo acme\/repo --json body\n/);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "failed", error: "no-progress" }) });
    });

    test("rejects a before snapshot that differs from the body captured before the pass", () => {
      stage(trustedVerdict, afterBody, { actualBeforeBody: "Evidence head: <stale> & different old" });
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "failed", error: "no-progress" }) });
    });

    test("credits a genuine correction carried in the complete documented handoff", () => {
      stage(trustedVerdict, afterBody, { handoff: fullHandoff(trustedUrl) });
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "completed" }) });
    });

    test("credits a genuine correction when GitHub stores the pre-pass body with CRLF line endings", () => {
      const crlfBefore = "Evidence head: <stale>\r\n& old";
      writeGhStub(
        harness,
        JSON.stringify([{ number: 26, headRefOid: head }]),
        JSON.stringify({ body: crlfBefore, comments: [trustedVerdict, untrustedVerdict] }),
      );
      const record = formatPrBodyCorrectionRecord({
        headSha: head,
        verdictIdentity: identityKey(verdictRecordIdentity(trustedVerdict, head)),
        verdictUrl: trustedUrl,
        actor: "ptstory",
        beforeBody: "Evidence head: <stale>\n& old",
        afterBody,
      });
      writeFileSync(join(harness.workdir, "staged-disposition.json"), JSON.stringify([
        { author: { login: "ptstory" }, createdAt: "2026-01-02T00:00:00Z", url: correctionUrl, body: record },
        { author: { login: "ptstory" }, createdAt: "2026-01-02T00:00:01Z", body: `PR: acme/repo#26\nhead SHA (before → after): ${head} → ${head}\n\nDisposition ledger:\n${ledgerRow(trustedUrl).trim()}\n\nNext action: review-gate-autosend https://github.com/acme/repo/pull/26` },
      ]), "utf8");
      writeFileSync(join(harness.workdir, "staged-pr-body"), afterBody, "utf8");
      writeHarnessStub(harness, `cp "${harness.workdir}/staged-disposition.json" "${harness.workdir}/disposition.json"\ncp "${harness.workdir}/staged-pr-body" "${harness.workdir}/pr-body"`, 0, false);
      const result = runPoller(harness);
      expect(result.status).toBe(0);
      expect(readState(harness.statePath)).toEqual({ 26: expect.objectContaining({ status: "completed" }) });
    });
  });

  test("does not infer verified PR progress from an unmerged or incomparable target head", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 27, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({ comments: [{
        author: { login: "review-bot" },
        body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/27\n",
        createdAt: "2026-01-01T00:00:00Z",
      }] }),
    );
    writeFileSync(harness.comparisonJson, JSON.stringify([{ status: "diverged", ahead_by: 0, files: [{ filename: "src/api.ts" }] }]), "utf8");
    writeHarnessStub(harness, `:`, 0, false);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      27: expect.objectContaining({ status: "failed", exitCode: 0, error: "no-progress" }),
    });
  });

  test("records no-progress after a zero-exit worker when the PR head is unchanged and no new replies exist", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 25, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({
        comments: [{
          author: { login: "review-bot" },
          body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/25\n",
          createdAt: "2026-01-01T00:00:00Z",
        }],
      }),
    );
    writeHarnessStub(harness, `:`, 0, false);

    const result = runPoller(harness, { RG_NOW_MS: "100000" });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readState(harness.statePath)).toEqual({
      25: expect.objectContaining({
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        status: "failed",
        attempts: 1,
        exitCode: 0,
        error: "no-progress",
        nextRetryAt: 160000,
      }),
    });
    expect(readFileSync(harness.ghLog, "utf8")).toContain("labels,headRefOid");

    const beforeRetry = runPoller(harness, { RG_NOW_MS: "159999" });
    expect(beforeRetry.status).toBe(0);
    expect(beforeRetry.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readState(harness.statePath)).toEqual({
      25: expect.objectContaining({
        status: "failed",
        attempts: 1,
        error: "no-progress",
        nextRetryAt: 160000,
      }),
    });
  });

  test("migrates legacy string state to completed without relaunching", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 18, headRefOid: "3333333333333333333333333333333333333333" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: 3333333333333333333333333333333333333333\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/18\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeFileSync(harness.statePath, JSON.stringify({ 18: "3333333333333333333333333333333333333333" }, null, 2));
    writeHarnessStub(harness, `printf 'unexpected launch\\n' >&2`, 91);

    const result = runPoller(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(readState(harness.statePath)).toEqual({
      18: expect.objectContaining({
        headSha: "3333333333333333333333333333333333333333",
        status: "completed",
        attempts: 1,
      }),
    });
  });

  test("keeps a completed same-head attempt bound to its verdict across runs, so only a newer verdict relaunches", () => {
    const head = "3434343434343434343434343434343434343434";
    const verdictBody = (round: number) => `## review-gate: needs-fix\nhead-sha: ${head}\nreview-round: ${round}\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/27\n`;
    const olderAt = "2026-01-01T00:00:00Z";
    const newerAt = "2026-01-02T00:00:00Z";
    writeGhStub(
      harness,
      JSON.stringify([{ number: 27, headRefOid: head }]),
      JSON.stringify({
        comments: [
          { author: { login: "review-bot" }, body: verdictBody(0), createdAt: olderAt },
          { author: { login: "review-bot" }, body: verdictBody(1), createdAt: newerAt },
        ],
      }),
    );
    const completedFor = (commentedAt: string, reviewRound: number) => JSON.stringify({
      27: {
        headSha: head,
        status: "completed",
        attempts: 1,
        createdAt: 1,
        lastAttemptAt: 1,
        updatedAt: 1,
        nextRetryAt: null,
        exitCode: null,
        error: null,
        resultingSha: head,
        verdictKey: gateVerdictKey({ verdict: "needs-fix", headSha: head, reviewRound, reviewedFiles: 1, commentedAt, commentId: null, commentUrl: null, lastEditedAt: commentedAt }),
      },
    }, null, 2);

    writeFileSync(harness.statePath, completedFor(newerAt, 1));
    writeHarnessStub(harness, `printf 'unexpected launch\\n' >&2`, 91);
    expect(runPoller(harness).status).toBe(0);
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");

    writeFileSync(harness.statePath, completedFor(olderAt, 0));
    writeHarnessStub(harness, "", 0);
    expect(runPoller(harness).status).toBe(0);
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
  });

  test("uses the stale in-progress timeout instead of the retry backoff", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 19, headRefOid: "4444444444444444444444444444444444444444" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: 4444444444444444444444444444444444444444\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/19\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeFileSync(
      harness.statePath,
      JSON.stringify(
        {
          19: {
            headSha: "4444444444444444444444444444444444444444",
            status: "in-progress",
            attempts: 1,
            createdAt: 1,
            lastAttemptAt: 1,
            updatedAt: 1,
            nextRetryAt: null,
            exitCode: null,
            error: null,
            resultingSha: null,
          },
        },
        null,
        2,
      ),
    );

    writeHarnessStub(harness, `:`, 0);

    const backoffOnlyResult = runPoller(harness, { RG_NOW_MS: "60001" });

    expect(backoffOnlyResult.status).toBe(0);
    expect(backoffOnlyResult.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(readState(harness.statePath)).toEqual({
      19: expect.objectContaining({
        status: "in-progress",
        attempts: 1,
      }),
    });

    rmSync(harness.workerLog, { force: true });
    writeFileSync(harness.workerLog, "", "utf8");
    writeFileSync(
      harness.statePath,
      JSON.stringify(
        {
          19: {
            headSha: "4444444444444444444444444444444444444444",
            status: "in-progress",
            attempts: 1,
            createdAt: 1,
            lastAttemptAt: 1,
            updatedAt: 1,
            nextRetryAt: null,
            exitCode: null,
            error: null,
            resultingSha: null,
          },
        },
        null,
        2,
      ),
    );
    writeHarnessStub(harness, `:`, 0);

    const staleResult = runPoller(harness, {
      RG_NOW_MS: "1800001",
      RG_STALE_IN_PROGRESS_TIMEOUT_MS: "1800000",
    });

    expect(staleResult.status).toBe(0);
    expect(staleResult.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
    expect(readState(harness.statePath)).toEqual({
      19: expect.objectContaining({
        status: "completed",
        attempts: 2,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });

  test.each([0, 299999])(
    "falls back to the default stale timeout when the override is below minimum (%i)",
    (overrideMs) => {
      writeGhStub(
        harness,
        JSON.stringify([{ number: 22, headRefOid: "8888888888888888888888888888888888888888" }]),
        JSON.stringify({
          comments: [
            {
              author: { login: "review-bot" },
              body: "## review-gate: needs-fix\nhead-sha: 8888888888888888888888888888888888888888\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/22\n",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
        }),
      );

      writeInProgressState(
        harness,
        22,
        "8888888888888888888888888888888888888888",
        1,
      );
      writeHarnessStub(harness, `printf 'unexpected relaunch\n' >&2`, 91);

      const result = runPoller(harness, {
        RG_NOW_MS: "300000",
        RG_STALE_IN_PROGRESS_TIMEOUT_MS: String(overrideMs),
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(harness.workerLog, "utf8")).toBe("");
      expect(readState(harness.statePath)).toEqual({
        22: expect.objectContaining({
          headSha: "8888888888888888888888888888888888888888",
          status: "in-progress",
          attempts: 1,
        }),
      });
    },
  );

  test("falls back to the default stale timeout when the override is above maximum", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 23, headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/23\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeInProgressState(harness, 23, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1);
    writeHarnessStub(harness, `:`, 0);

    const result = runPoller(harness, {
      RG_NOW_MS: "1800001",
      RG_STALE_IN_PROGRESS_TIMEOUT_MS: "86400001",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
    expect(readState(harness.statePath)).toEqual({
      23: expect.objectContaining({
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        status: "completed",
        attempts: 2,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });

  test("honors a valid in-range stale timeout override at the minimum boundary", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 24, headRefOid: "cccccccccccccccccccccccccccccccccccccccc" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: cccccccccccccccccccccccccccccccccccccccc\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/24\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeInProgressState(harness, 24, "cccccccccccccccccccccccccccccccccccccccc", 1);
    writeHarnessStub(harness, `:`, 0);
    const result = runPoller(harness, {
      RG_NOW_MS: "300001",
      RG_STALE_IN_PROGRESS_TIMEOUT_MS: "300000",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
    expect(readState(harness.statePath)).toEqual({
      24: expect.objectContaining({
        headSha: "cccccccccccccccccccccccccccccccccccccccc",
        status: "completed",
        attempts: 2,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });

  test("escalates an in-progress record already at max attempts without relaunching", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 20, headRefOid: "6666666666666666666666666666666666666666" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: 6666666666666666666666666666666666666666\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/20\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeFileSync(
      harness.statePath,
      JSON.stringify(
        {
          20: {
            headSha: "6666666666666666666666666666666666666666",
            status: "in-progress",
            attempts: 5,
            lastAttemptAt: 1,
          },
        },
        null,
        2,
      ),
    );

    writeHarnessStub(harness, `:`, 0);

    const result = runPoller(harness, { RG_NOW_MS: "2" });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(readState(harness.statePath)).toEqual({
      20: expect.objectContaining({
        headSha: "6666666666666666666666666666666666666666",
        status: "escalated",
        attempts: 5,
      }),
    });
  });

  test("escalates on the fifth failed attempt and will not relaunch", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 21, headRefOid: "7777777777777777777777777777777777777777" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: 7777777777777777777777777777777777777777\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/21\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeFileSync(
      harness.statePath,
      JSON.stringify(
        {
          21: {
            headSha: "7777777777777777777777777777777777777777",
            status: "failed",
            attempts: 4,
            nextRetryAt: 1,
          },
        },
        null,
        2,
      ),
    );

    writeHarnessStub(harness, `printf 'attempt 5 failed\n' >&2`, 37);

    const firstRun = runPoller(harness, { RG_NOW_MS: "2" });

    expect(firstRun.status).toBe(0);
    expect(firstRun.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
    expect(readState(harness.statePath)).toEqual({
      21: expect.objectContaining({
        headSha: "7777777777777777777777777777777777777777",
        status: "escalated",
        attempts: 5,
        exitCode: 37,
        error: "attempt 5 failed",
      }),
    });

    rmSync(harness.workerLog, { force: true });
    writeFileSync(harness.workerLog, "", "utf8");

    const secondRun = runPoller(harness, { RG_NOW_MS: "3" });

    expect(secondRun.status).toBe(0);
    expect(secondRun.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).toBe("");
    expect(readState(harness.statePath)).toEqual({
      21: expect.objectContaining({
        headSha: "7777777777777777777777777777777777777777",
        status: "escalated",
        attempts: 5,
      }),
    });
  });

  test("treats a new head SHA as a fresh record", () => {
    writeGhStub(
      harness,
      JSON.stringify([{ number: 15, headRefOid: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }]),
      JSON.stringify({
        comments: [
          {
            author: { login: "review-bot" },
            body: "## review-gate: needs-fix\nhead-sha: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/15\n",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    writeFileSync(
      harness.statePath,
      JSON.stringify(
        {
          15: {
            headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            status: "failed",
            attempts: 5,
            nextRetryAt: 1,
          },
        },
        null,
        2,
      ),
    );

    writeHarnessStub(
      harness,
      `if ! [ -f "${harness.statePath}" ]; then
  printf 'state missing for fresh record\n' >&2
  exit 94
fi
`,
      0,
    );

    const result = runPoller(harness, { RG_NOW_MS: "2" });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(harness.workerLog, "utf8")).not.toBe("");
    expect(readState(harness.statePath)).toEqual({
      15: expect.objectContaining({
        headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        status: "completed",
        attempts: 1,
        resultingSha: "2222222222222222222222222222222222222222",
      }),
    });
  });
});
