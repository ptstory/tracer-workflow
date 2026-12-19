import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptPath = "tooling/review-gate-autosend/review-gate-autosend.ts";
const userscriptPath = join(repoRoot, "tooling/review-gate-autosend/review-gate-autosend.user.js");
const userscriptSource = readFileSync(userscriptPath, "utf8");
const pullRequestUrl = "https://github.com/ptstory/tracer-workflow/pull/12";
const currentHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const reviewPrompt = `@review-gate ${pullRequestUrl}`;
const reviewQuery = new URLSearchParams({ q: reviewPrompt }).toString();
const encodedReviewPrompt = reviewQuery.slice("q=".length);
const pendingReviewUrl = `https://chatgpt.com/?${reviewQuery}`;
const oldHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type CommentFixture = { author: { login: string }; body: string; createdAt: string; url?: string };

type Harness = { root: string; bin: string; openLog: string; targetRoot: string; commentLog: string; statePath: string };
type ExistingRecord = { body: string; author: string; url: string };

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function makeHarness(comments: CommentFixture[], headRefOid = currentHead, body = "new PR body", existingRecords: ExistingRecord[] = []): Harness {
  const root = mkdtempSync(join(tmpdir(), "review-gate-autosend-"));
  const bin = join(root, "bin");
  const openLog = join(root, "open.log");
  const targetRoot = join(root, "foreign-repo");
  const commentLog = join(root, "posted-comment.md");
  const statePath = join(root, "pull-request.json");
  const skillsDirectory = join(root, ".agents/skills");
  const payload = JSON.stringify({ number: 12, headRefOid, body, comments: [...comments.map((comment) => ({ ...comment, url: comment.url ?? "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1" })), ...existingRecords.map((record) => ({ author: { login: record.author }, body: record.body, createdAt: "2026-12-07T00:00:00Z", url: record.url }))] });
  writeFileSync(statePath, payload, "utf8");
  const ghPath = join(bin, "gh");
  const openPath = join(bin, "open");
  const ghStub = `#!/bin/sh\nif [ "$1" = "pr" ] && [ "$2" = "view" ]; then\n  node -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1],"utf8")+"\\n")' ${shellQuote(statePath)}\nelif [ "$1" = "api" ] && [ "$2" = "user" ]; then\n  printf '%s\\n' 'operator'\nelif [ "$1" = "pr" ] && [ "$2" = "comment" ]; then\n  body_file=''\n  while [ "$#" -gt 0 ]; do\n    if [ "$1" = "--body-file" ]; then\n      shift\n      body_file="$1"\n      break\n    fi\n    shift\n  done\n  cp "$body_file" ${shellQuote(commentLog)}\n  record_id=$(node -e 'const fs=require("node:fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).comments.length+1))' ${shellQuote(statePath)})\n  record_url="https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-$record_id"\n  node -e 'const fs=require("node:fs");const [statePath,bodyPath,url]=process.argv.slice(1);const state=JSON.parse(fs.readFileSync(statePath,"utf8"));state.comments.push({author:{login:"operator"},body:fs.readFileSync(bodyPath,"utf8"),createdAt:"2026-12-07T00:00:01Z",url});fs.writeFileSync(statePath,JSON.stringify(state))' ${shellQuote(statePath)} "$body_file" "$record_url"\n  printf '%s\\n' "$record_url"\nelse\n  exit 2\nfi\n`;  const openStub = `#!/bin/sh\nprintf '%s\\n' "$@" >> ${shellQuote(openLog)}\n`;
  requireDirectory(bin);
  requireDirectory(targetRoot);
  requireDirectory(skillsDirectory);
  symlinkSync(join(repoRoot, "skills/from-issue"), join(skillsDirectory, "from-issue"), "dir");
  symlinkSync(join(repoRoot, "skills/from-pr-review"), join(skillsDirectory, "from-pr-review"), "dir");
  writeExecutable(ghPath, ghStub);
  writeExecutable(openPath, openStub);
  return { root, bin, openLog, targetRoot, commentLog, statePath };
}

function requireDirectory(path: string): void {
  mkdirSync(path, { recursive: true });
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function runAutosend(harness: Harness, skill = "from-issue", options: { afterPrBodyFix?: boolean; launchMode?: string; beforeBodyFile?: string; rebaselineReason?: string } = {}) {
  const args = [
    ...(options.afterPrBodyFix ? ["--after-pr-body-fix", "--before-body-file", shellQuote(options.beforeBodyFile ?? "")] : []),
    ...(options.rebaselineReason === undefined ? [] : ["--rebaseline", shellQuote(options.rebaselineReason)]),
    shellQuote(pullRequestUrl),
  ].join(" ");
  const invocation = 'skill_dir="$(cd "$HOME/.agents/skills/$1" && pwd -P)" && bun "$skill_dir/../../tooling/review-gate-autosend/review-gate-autosend.ts" ' + args;
  const { TRACER_REVIEW_LAUNCH: _launchMode, ...baseEnv } = process.env;
  return spawnSync("sh", ["-c", invocation, "review-gate-autosend", skill], {
    cwd: harness.targetRoot,
    env: {
      ...baseEnv,
      HOME: harness.root,
      TRACER_REVIEWER_LOGINS: "reviewer",
      ...(options.launchMode === undefined ? {} : { TRACER_REVIEW_LAUNCH: options.launchMode }),
      PATH: `${harness.bin}:${process.env.PATH ?? ""}`,
    },
    encoding: "utf8",
  });
}

function makeUserscriptHarness(composerText: string, options: { locksAvailable?: boolean; lockAvailable?: boolean; storage?: Map<string, string> } = {}) {
  let now = 0;
  let sendCount = 0;
  const timers: Array<{ callback: () => void; active: boolean }> = [];
  const storage = options.storage ?? new Map<string, string>();
  const lockNames: string[] = [];
  const composer = { value: composerText, innerText: "" };
  const button = { disabled: false, click: () => { sendCount += 1; } };
  const location = { href: "https://chatgpt.com/", search: "" };
  const context = {
    console: { info: () => {}, warn: () => {} },
    URLSearchParams,
    location,
    window: { localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    } },
    navigator: { locks: options.locksAvailable === false ? undefined : { request: (name: string, _options: unknown, callback: (lock: object | null) => unknown) => {
      lockNames.push(name);
      return callback(options.lockAvailable === false ? null : {});
    } } },
    document: { querySelector: (selector: string) => selector.includes("button") ? button : composer },
    setInterval: (callback: () => void) => {
      const timer = { callback, active: true };
      timers.push(timer);
      return timer;
    },
    clearInterval: (timer: { active: boolean }) => { timer.active = false; },
    Date: { now: () => now },
  };
  return {
    composer,
    storage,
    get sendCount() { return sendCount; },
    get lockNames() { return lockNames; },
    run(search: string) {
      location.search = search;
      runInNewContext(userscriptSource, context);
    },
    tick(milliseconds: number) {
      now += milliseconds;
      timers.filter((timer) => timer.active).forEach((timer) => timer.callback());
    },
  };
}

function verdictComment(headSha: string, verdict = "merge-candidate", options: { conforming?: boolean; body?: string } = {}): CommentFixture {
  const nextAction = verdict === "merge-candidate" ? "gh pr ready 12" :
    verdict === "needs-fix" ? `from-pr-review ${pullRequestUrl}` : "gh pr view 12 --web";
  const blockingSet = verdict === "needs-fix" ? "PR body" : "";
  return {
    author: { login: "reviewer" },
    body: options.body ?? `## review-gate: ${verdict}\nhead-sha: ${headSha}\nreview-round: 0\nreviewed-files: 1\nblocking-set: ${blockingSet}\nnext-action: ${nextAction}\n`,
    ...(options.conforming === false ? {} : { url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1" }),
    createdAt: "2026-10-01T00:00:00Z",
  };
}

describe("tooling/review-gate-autosend", () => {
  test("does not launch for a current-head verdict and prints its next action", () => {
    const harness = makeHarness([verdictComment(currentHead)]);
    try {
      const result = runAutosend(harness);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PR URL: https://github.com/ptstory/tracer-workflow/pull/12");
      expect(result.stdout).toContain("Current Review Gate verdict: merge-candidate");
      expect(result.stdout).toContain("Next action: gh pr ready 12");
      expect(existsSync(harness.openLog) ? readFileSync(harness.openLog, "utf8") : "").toBe("");
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("default guard still suppresses same-head PR-body-only needs-fix", () => {
    const harness = makeHarness([verdictComment(currentHead, "needs-fix")]);
    try {
      const result = runAutosend(harness, "from-pr-review");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`Next action: from-pr-review ${pullRequestUrl}`);
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("explicit post-fix handoff publishes body evidence linked to the prior verdict", () => {
    const harness = makeHarness([verdictComment(currentHead, "needs-fix")]);
    try {
      const beforeBodyFile = join(harness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old <PR> body", "utf8");
      const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Verified PR-body correction evidence: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2");
      expect(result.stdout).toContain("Review Gate opened in the background; submission is limited to once per PR head and request.");
      expect(readFileSync(harness.openLog, "utf8")).toContain("Verified+correction+record%3A+https%3A%2F%2Fgithub.com%2Fptstory%2Ftracer-workflow%2Fpull%2F12%23issuecomment-2");
      const bodyRecord = readFileSync(harness.commentLog, "utf8");
      expect(bodyRecord).toContain("Prior trusted verdict: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1");
      expect(bodyRecord).toContain("Reviewed head: " + currentHead);
      expect(bodyRecord).toContain("old &lt;PR&gt; body");
      expect(bodyRecord).toContain("new PR body");
      expect(bodyRecord).toContain("Record author: operator");
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("rebaseline override records the reason before opening and retries once per request", () => {
    const harness = makeHarness([verdictComment(currentHead, "merge-candidate")]);
    try {
      const result = runAutosend(harness, "from-issue", { rebaselineReason: "binding issue scope was materially amended" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Operator rebaseline reason recorded:");
      const rebaselineRecord = readFileSync(harness.commentLog, "utf8");
      expect(rebaselineRecord).toContain("Overridden trusted verdict: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1");
      expect(rebaselineRecord).toContain("binding issue scope was materially amended");
      expect(rebaselineRecord).toContain("Record author: operator");
      const comments = JSON.parse(readFileSync(harness.statePath, "utf8")).comments as CommentFixture[];
      const verdictIdentity = createHash("sha256").update(JSON.stringify({
        author: "reviewer",
        bodyHash: createHash("sha256").update(verdictComment(currentHead).body).digest("hex"),
        commentedAt: "2026-10-01T00:00:00Z",
        url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1",
        headSha: currentHead,
      })).digest("hex");
      expect(comments.at(-1)?.body).toStartWith(`<!-- review-gate-rebaseline:${currentHead}:${verdictIdentity}:`);
      const launched = readFileSync(harness.openLog, "utf8");
      expect(launched).toContain("Operator+rebaseline+reason%3A+binding+issue+scope+was+materially+amended");
      expect(launched).toContain("Verified+correction+record%3A+https%3A%2F%2Fgithub.com%2Fptstory%2Ftracer-workflow%2Fpull%2F12%23issuecomment-2");
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("does not reuse a rebaseline record when another trusted verdict wins a timestamp tie", () => {
    const firstVerdict = verdictComment(currentHead, "merge-candidate");
    const initialHarness = makeHarness([firstVerdict]);
    let recordBody: string;
    let originalComments: CommentFixture[];
    try {
      const first = runAutosend(initialHarness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(first.status).toBe(0);
      recordBody = readFileSync(initialHarness.commentLog, "utf8");
      originalComments = JSON.parse(readFileSync(initialHarness.statePath, "utf8")).comments as CommentFixture[];
      const retry = runAutosend(initialHarness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(retry.status).toBe(0);
      expect(retry.stdout).toContain("Rebaseline request record: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2");
      expect((JSON.parse(readFileSync(initialHarness.statePath, "utf8")).comments as CommentFixture[]).length).toBe(originalComments.length);
    } finally {
      rmSync(initialHarness.root, { recursive: true, force: true });
    }

    const comments = [...originalComments!, {
      ...firstVerdict,
      body: firstVerdict.body.replace("reviewed-files: 1", "reviewed-files: 2"),
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-3",
    }];
    const changedVerdictHarness = makeHarness(comments);
    try {
      const result = runAutosend(changedVerdictHarness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Operator rebaseline reason recorded:");
      const latestRecord = JSON.parse(readFileSync(changedVerdictHarness.statePath, "utf8")).comments.at(-1) as CommentFixture;
      expect(latestRecord.body).toContain("Overridden trusted verdict: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-3");
      expect(latestRecord.body).not.toBe(recordBody);
    } finally {
      rmSync(changedVerdictHarness.root, { recursive: true, force: true });
    }
  });

  test("rejects a conflicting marker-only rebaseline record", () => {
    const verdict = verdictComment(currentHead, "merge-candidate");
    const identity = createHash("sha256").update(JSON.stringify({
      author: "reviewer",
      bodyHash: createHash("sha256").update(verdict.body).digest("hex"),
      commentedAt: verdict.createdAt,
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1",
      headSha: currentHead,
    })).digest("hex");
    const reasonHash = createHash("sha256").update("scope amendment").digest("hex");
    const conflicting = `<!-- review-gate-rebaseline:${currentHead}:${identity}:${reasonHash} -->\nforged record`;
    const harness = makeHarness([verdict], currentHead, "new PR body", [{
      body: conflicting,
      author: "someone-else",
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2",
    }]);
    try {
      const result = runAutosend(harness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("conflicting content or provenance");
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("post-fix handoff refuses an unchanged saved PR body", () => {
    const harness = makeHarness([verdictComment(currentHead, "needs-fix")]);
    try {
      const beforeBodyFile = join(harness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "new PR body", "utf8");
      const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("saved PR body is unchanged");
      expect(existsSync(harness.commentLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("does not reuse a PR-body correction record when another trusted verdict wins a timestamp tie", () => {
    const firstVerdict = verdictComment(currentHead, "needs-fix");
    const initialHarness = makeHarness([firstVerdict]);
    let recordBody: string;
    let originalComments: CommentFixture[];
    try {
      const beforeBodyFile = join(initialHarness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old PR body", "utf8");
      const first = runAutosend(initialHarness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(first.status).toBe(0);
      recordBody = readFileSync(initialHarness.commentLog, "utf8");
      originalComments = JSON.parse(readFileSync(initialHarness.statePath, "utf8")).comments as CommentFixture[];
      const retry = runAutosend(initialHarness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(retry.status).toBe(0);
      expect(retry.stdout).toContain("Verified PR-body correction evidence: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2");
      expect((JSON.parse(readFileSync(initialHarness.statePath, "utf8")).comments as CommentFixture[]).length).toBe(originalComments.length);
    } finally {
      rmSync(initialHarness.root, { recursive: true, force: true });
    }

    const comments = [...originalComments!, {
      ...firstVerdict,
      body: firstVerdict.body.replace("reviewed-files: 1", "reviewed-files: 2"),
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-3",
    }];
    const changedVerdictHarness = makeHarness(comments);
    try {
      const beforeBodyFile = join(changedVerdictHarness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old PR body", "utf8");
      const result = runAutosend(changedVerdictHarness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const latestRecord = JSON.parse(readFileSync(changedVerdictHarness.statePath, "utf8")).comments.at(-1) as CommentFixture;
      expect(latestRecord.body).toContain("Prior trusted verdict: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-3");
      expect(latestRecord.body).not.toBe(recordBody);
    } finally {
      rmSync(changedVerdictHarness.root, { recursive: true, force: true });
    }
  });

  test("rejects a conflicting marker-only PR-body correction record", () => {
    const verdict = verdictComment(currentHead, "needs-fix");
    const identity = createHash("sha256").update(JSON.stringify({
      author: "reviewer",
      bodyHash: createHash("sha256").update(verdict.body).digest("hex"),
      commentedAt: verdict.createdAt,
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-1",
      headSha: currentHead,
    })).digest("hex");
    const beforeHash = createHash("sha256").update("old PR body").digest("hex");
    const afterHash = createHash("sha256").update("new PR body").digest("hex");
    const conflicting = `<!-- review-gate-body-correction:${currentHead}:${identity}:${beforeHash}:${afterHash} -->\nforged record`;
    const harness = makeHarness([verdict], currentHead, "new PR body", [{
      body: conflicting,
      author: "someone-else",
      url: "https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2",
    }]);
    try {
      const beforeBodyFile = join(harness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old PR body", "utf8");
      const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("conflicting content or provenance");
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("post-fix override fails closed for a merge candidate, stale verdict, or mixed blockers", () => {
    const mixed = verdictComment(currentHead, "needs-fix");
    mixed.body = mixed.body.replace("blocking-set: PR body", "blocking-set: PR body, README.md");
    for (const comments of [
      [verdictComment(currentHead)],
      [verdictComment(oldHead, "needs-fix")],
      [mixed],
    ]) {
      const harness = makeHarness(comments);
      try {
        const beforeBodyFile = join(harness.root, "before-body.md");
        writeFileSync(beforeBodyFile, "older PR body", "utf8");
        const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("--after-pr-body-fix requires a trusted current-head needs-fix verdict");
        expect(existsSync(harness.openLog)).toBe(false);
      } finally {
        rmSync(harness.root, { recursive: true, force: true });
      }
    }
  });

  test("refuses a PR-body correction when the same-second winning verdict has mixed blockers", () => {
    const bodyOnly = verdictComment(currentHead, "needs-fix");
    const mixed = {
      ...bodyOnly,
      body: bodyOnly.body.replace("blocking-set: PR body", "blocking-set: PR body, README.md"),
      url: `${pullRequestUrl}#issuecomment-2`,
    };
    const harness = makeHarness([bodyOnly, mixed]);
    try {
      const beforeBodyFile = join(harness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old PR body", "utf8");
      const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("whose sole blocker is PR body");
      expect(existsSync(harness.commentLog)).toBe(false);
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("rejects PR-body correction evidence when a newer same-second trusted marker is malformed", () => {
    const valid = verdictComment(currentHead, "needs-fix");
    const malformed = {
      ...valid,
      body: valid.body.replace("reviewed-files: 1\n", ""),
      url: `${pullRequestUrl}#issuecomment-2`,
    };
    const harness = makeHarness([valid, malformed]);
    try {
      const beforeBodyFile = join(harness.root, "before-body.md");
      writeFileSync(beforeBodyFile, "old PR body", "utf8");
      const result = runAutosend(harness, "from-pr-review", { afterPrBodyFix: true, beforeBodyFile });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("requires a trusted current-head needs-fix verdict");
      expect(existsSync(harness.commentLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("cancels the override if a same-second verdict takes over during the live recheck", () => {
    const initial = verdictComment(currentHead, "merge-candidate");
    const replacement = {
      ...initial,
      body: initial.body.replace("reviewed-files: 1", "reviewed-files: 2"),
      url: `${pullRequestUrl}#issuecomment-2`,
    };
    const harness = makeHarness([initial]);
    try {
      const subsequentState = join(harness.root, "subsequent-pull-request.json");
      writeFileSync(subsequentState, JSON.stringify({
        ...JSON.parse(readFileSync(harness.statePath, "utf8")),
        comments: [initial, replacement],
      }), "utf8");
      const ghPath = join(harness.bin, "gh");
      const underlyingGh = join(harness.bin, "gh-stub");
      writeExecutable(underlyingGh, readFileSync(ghPath, "utf8"));
      writeExecutable(ghPath, `#!/bin/sh\nif [ "$1" = "api" ] && [ "$2" = "user" ]; then\n  cp ${shellQuote(subsequentState)} ${shellQuote(harness.statePath)}\nfi\nexec ${shellQuote(underlyingGh)} "$@"\n`);
      const result = runAutosend(harness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("trusted verdict changed before the durable review record could be posted");
      expect(existsSync(harness.commentLog)).toBe(false);
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("launches for a verdict on an older head", () => {
    const harness = makeHarness([verdictComment(oldHead)]);
    try {
      const result = runAutosend(harness);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PR URL: https://github.com/ptstory/tracer-workflow/pull/12");
      expect(result.stdout).toContain("Review Gate opened in the background; submission is limited to once per PR head and request.");
      expect(readFileSync(harness.openLog, "utf8")).toContain(`autosend=1&head=${currentHead}&request=`);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("launches when no verdict exists", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PR URL: https://github.com/ptstory/tracer-workflow/pull/12");
      expect(result.stdout).toContain("Review Gate opened in the background; submission is limited to once per PR head and request.");
      expect(readFileSync(harness.openLog, "utf8")).toContain(`autosend=1&head=${currentHead}&request=`);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("automatic mode is the default and opens a request keyed to PR and head", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness);
      expect(result.status).toBe(0);
      expect(readFileSync(harness.openLog, "utf8")).toContain(`-g\nhttps://chatgpt.com/?q=${encodedReviewPrompt}&autosend=1&head=${currentHead}&request=`);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("rebaseline override requires an existing trusted current-head verdict", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness, "from-issue", { rebaselineReason: "scope amendment" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--rebaseline requires a trusted conforming verdict for the current head");
      expect(existsSync(harness.openLog)).toBe(false);
      expect(existsSync(harness.commentLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("invalid launch mode fails closed", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness, "from-issue", { launchMode: "foreground" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("TRACER_REVIEW_LAUNCH must be auto or manual");
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("manual launch mode prints a visible non-autosending request", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness, "from-issue", { launchMode: "manual" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Review Gate pending; manual mode did not open a browser or submit a prompt.");
      expect(result.stdout).toContain("Open manually when ready:");
      expect(result.stdout).toContain(pendingReviewUrl);
      expect(result.stdout).toContain("Open the URL in a fresh Review Gate conversation and submit the prompt.");
      expect(existsSync(harness.openLog)).toBe(false);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("resolves the helper from the from-pr-review skill in a foreign repository", () => {
    const harness = makeHarness([]);
    try {
      const result = runAutosend(harness, "from-pr-review");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PR URL: https://github.com/ptstory/tracer-workflow/pull/12");
      expect(result.stdout).toContain("Review Gate opened in the background; submission is limited to once per PR head and request.");
      expect(readFileSync(harness.openLog, "utf8")).toContain(`autosend=1&head=${currentHead}&request=`);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  test("a settled request is not sent again in a reused tab or another tab", () => {
    const harness = makeUserscriptHarness(reviewPrompt);
    const url = `?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(reviewPrompt)}`;
    harness.run(url);
    harness.tick(250);
    harness.tick(1500);
    harness.run(url);
    const secondTab = makeUserscriptHarness(reviewPrompt, { storage: harness.storage });
    secondTab.run(url);
    expect(harness.sendCount).toBe(1);
    expect(secondTab.sendCount).toBe(0);
  });

  test("only sends the exact expected prompt after it settles", () => {
    const harness = makeUserscriptHarness(reviewPrompt);
    harness.run(`?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(`@review-gate ${pullRequestUrl}`)}`);
    harness.tick(250);
    harness.tick(1500);
    expect(harness.sendCount).toBe(1);
    expect(harness.lockNames).toEqual([`review-gate-autosend:sent:ptstory/tracer-workflow#12:${currentHead}:${"e".repeat(64)}`]);
  });

  test.each(["different draft", `@review-gate ${pullRequestUrl} extra`, "@review-gate"]) (
    "does not send mismatched composer text: %s",
    (composerText) => {
      const harness = makeUserscriptHarness(composerText);
      harness.run(`?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(`@review-gate ${pullRequestUrl}`)}`);
      harness.tick(250);
      harness.tick(1500);
      harness.tick(250);
      expect(harness.sendCount).toBe(0);
    },
  );

  test("sends at most once for a PR head and request across distinct prompts", () => {
    const harness = makeUserscriptHarness(reviewPrompt);
    const request = "e".repeat(64);
    harness.run(`?autosend=1&head=${currentHead}&request=${request}&q=${encodeURIComponent(reviewPrompt)}`);
    harness.tick(250);
    harness.tick(1500);
    expect(harness.sendCount).toBe(1);
    const otherUrl = "https://github.com/ptstory/tracer-workflow/pull/13";
    harness.composer.value = `@review-gate ${otherUrl}`;
    harness.run(`?autosend=1&head=${currentHead}&request=${request}&q=${encodeURIComponent(`@review-gate ${otherUrl}`)}`);
    expect(harness.sendCount).toBe(1);
  });

  test("leaves the prompt for manual send when a cross-tab lock is unavailable", () => {
    const harness = makeUserscriptHarness(reviewPrompt, { locksAvailable: false });
    harness.run(`?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(reviewPrompt)}`);
    expect(harness.sendCount).toBe(0);
    expect(harness.lockNames).toEqual([]);
  });

  test("does not send when another tab owns the same request lock", () => {
    const harness = makeUserscriptHarness(reviewPrompt, { lockAvailable: false });
    harness.run(`?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(reviewPrompt)}`);
    expect(harness.sendCount).toBe(0);
    expect(harness.lockNames).toEqual([`review-gate-autosend:sent:ptstory/tracer-workflow#12:${currentHead}:${"e".repeat(64)}`]);
  });

  test("requires the operator-provided rebaseline reason to match exactly", () => {
    const prompt = `${reviewPrompt}\n\nOperator rebaseline reason: amended scope\nRecord this exact reason in the verdict as \`rebaseline-reason: changed scope\`.`;
    const harness = makeUserscriptHarness(prompt);
    harness.run(`?autosend=1&head=${currentHead}&request=${"e".repeat(64)}&q=${encodeURIComponent(prompt)}`);
    expect(harness.sendCount).toBe(0);
  });

  test("only accepts an exact PR URL plus valid rebaseline and correction evidence", () => {
    const request = "e".repeat(64);
    const unsafePrompts = [
      `${reviewPrompt}\n\nOperator rebaseline reason: changed scope\nRecord this exact reason in the verdict as \`rebaseline-reason: changed scope\`.`,
      `${reviewPrompt}\n\nVerified correction record: https://github.com/other/repo/pull/12#issuecomment-2`,
      `${reviewPrompt}\nextra`,
    ];
    for (const prompt of unsafePrompts) {
      const harness = makeUserscriptHarness(prompt);
      harness.run(`?autosend=1&head=${currentHead}&request=${request}&q=${encodeURIComponent(prompt)}`);
      expect(harness.sendCount).toBe(0);
    }
    const safePrompt = `${reviewPrompt}\n\nOperator rebaseline reason: amended scope\nRecord this exact reason in the verdict as \`rebaseline-reason: amended scope\`.\n\nVerified correction record: https://github.com/ptstory/tracer-workflow/pull/12#issuecomment-2`;
    const harness = makeUserscriptHarness(safePrompt);
    harness.run(`?autosend=1&head=${currentHead}&request=${request}&q=${encodeURIComponent(safePrompt)}`);
    harness.tick(250);
    harness.tick(1500);
    expect(harness.sendCount).toBe(1);
  });
});
