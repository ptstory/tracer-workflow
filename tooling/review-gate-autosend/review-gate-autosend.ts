#!/usr/bin/env bun

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestConformingGateComment, parseGateBody, parseGateReviewMetadata, reviewerLogins, type Comment } from "../lib/verdict";

const PR_URL_PATTERN = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

type ReviewComment = Comment & { url?: string };

type PullRequest = {
  number: number;
  headRefOid: string;
  body: string;
  comments: ReviewComment[];
};

type PullRequestTarget = { owner: string; repository: string; number: number };
type VerdictRecordIdentity = { author: string; bodyHash: string; commentedAt: string; url: string; headSha: string };

function parsePullRequestUrl(value: string): { owner: string; repository: string; number: number } {
  const match = value.match(PR_URL_PATTERN);
  if (!match) throw new Error("expected a GitHub pull request URL in the form https://github.com/<owner>/<repo>/pull/<n>");
  return { owner: match[1], repository: match[2], number: Number(match[3]) };
}

function readPullRequest(owner: string, repository: string, number: number): PullRequest {
  const output = execFileSync("gh", [
    "pr", "view", String(number), "--repo", `${owner}/${repository}`, "--json", "number,headRefOid,body,comments",
  ], { encoding: "utf8" });
  const payload = JSON.parse(output) as Partial<PullRequest>;
  if (payload.number !== number || typeof payload.headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(payload.headRefOid) || typeof payload.body !== "string" || !Array.isArray(payload.comments)) {
    throw new Error("GitHub returned incomplete pull request or comment data");
  }
  const comments = payload.comments.map((comment) => {
    if (!comment || typeof comment !== "object" || typeof comment.body !== "string" || typeof comment.createdAt !== "string") {
      throw new Error("GitHub returned an incomplete pull request comment");
    }
    return {
      ...comment,
      author: comment.author && typeof comment.author.login === "string" ? comment.author : null,
    };
  });
  return { number, headRefOid: payload.headRefOid, body: payload.body, comments };
}

function nextActionFor(comments: Comment[], gate: NonNullable<ReturnType<typeof latestConformingGateComment>>): string {
  const trustedReviewers = reviewerLogins();
  const comment = comments.find((candidate) => {
    if (!candidate.author?.login || !trustedReviewers.has(candidate.author.login.toLowerCase())) return false;
    if (candidate.createdAt !== gate.commentedAt) return false;
    return candidate.body.startsWith(`## review-gate: ${gate.verdict}`) &&
      candidate.body.split(/\r?\n/).includes(`head-sha: ${gate.headSha}`);
  });
  return comment?.body.match(/^next-action:[ \t]*(.*?)\s*$/m)?.[1] ?? "not recorded";
}

function commentForGate(comments: ReviewComment[], gate: NonNullable<ReturnType<typeof latestConformingGateComment>> | null): ReviewComment | null {
  if (!gate) return null;
  const trusted = reviewerLogins();
  return comments.find((comment) => comment.createdAt === gate.commentedAt &&
    !!comment.author?.login && trusted.has(comment.author.login.toLowerCase()) &&
    comment.body.startsWith(`## review-gate: ${gate.verdict}`) &&
    comment.body.split(/\r?\n/).includes(`head-sha: ${gate.headSha}`)) ?? null;
}

function verdictRecordIdentity(comment: ReviewComment, headSha: string): VerdictRecordIdentity {
  if (!comment.author?.login || !comment.url) throw new Error("The trusted verdict identity is incomplete");
  return {
    author: comment.author.login.toLowerCase(),
    bodyHash: createHash("sha256").update(comment.body).digest("hex"),
    commentedAt: comment.createdAt,
    url: comment.url,
    headSha: headSha.toLowerCase(),
  };
}

function identityKey(identity: VerdictRecordIdentity): string {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function latestVerdictIdentity(pullRequest: PullRequest, target: PullRequestTarget): string | null {
  const latest = latestConformingGateComment(pullRequest.comments, { pullRequestNumber: target.number });
  if (!latest || latest.headSha !== pullRequest.headRefOid.toLowerCase()) return null;
  const comment = commentForGate(pullRequest.comments, latest);
  return comment ? identityKey(verdictRecordIdentity(comment, latest.headSha)) : null;
}

function currentActor(): string {
  const output = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
  if (!/^[\w.-]+$/.test(output)) throw new Error("GitHub returned an invalid authenticated commenter login");
  return output.toLowerCase();
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function bodyDifference(beforeBody: string, afterBody: string): string {
  const record = `Before PR body:\n${beforeBody}\n\nAfter PR body:\n${afterBody}`;
  if (record.length > 50000) throw new Error("PR body snapshots are too large to record safely in one review comment");
  return escapeHtml(record);
}

function lastUnparseableMarker(comments: ReviewComment[], headSha: string, pullRequestNumber: number): string {
  const trusted = reviewerLogins();
  return comments.filter((comment) => !!comment.author?.login && trusted.has(comment.author.login.toLowerCase()) &&
    comment.body.startsWith("## review-gate:") && comment.body.split(/\r?\n/).includes(`head-sha: ${headSha}`) &&
    !parseGateBody(comment.body, comment.createdAt, { pullRequestNumber }))
    .map((comment) => `${comment.createdAt}:${createHash("sha256").update(comment.body).digest("hex")}`)
    .at(-1) ?? "none";
}

function publishRecord(target: PullRequestTarget, body: string, expected: PullRequest, expectedVerdictIdentity: string, actor: string): string {
  const live = readPullRequest(target.owner, target.repository, target.number);
  if (live.headRefOid.toLowerCase() !== expected.headRefOid.toLowerCase() || live.body !== expected.body || latestVerdictIdentity(live, target) !== expectedVerdictIdentity) {
    throw new Error("PR head, body, or trusted verdict changed before the durable review record could be posted");
  }
  const marker = body.match(/^<!-- (review-gate-[^ ]+) -->/)?.[1];
  if (!marker) throw new Error("durable review record is missing its idempotency marker");
  const matches = live.comments.filter((comment) => comment.body.startsWith(`<!-- ${marker} -->`));
  if (matches.length > 1) throw new Error("multiple durable review records use the same idempotency marker");
  const existing = matches[0];
  if (existing) {
    if (existing.author?.login?.toLowerCase() !== actor || existing.body !== body || !existing.url) {
      throw new Error("an existing durable review record has conflicting content or provenance");
    }
    return existing.url;
  }
  const directory = mkdtempSync(join(tmpdir(), "tracer-review-gate-record-"));
  const bodyFile = join(directory, "comment.md");
  try {
    writeFileSync(bodyFile, body, "utf8");
    const output = execFileSync("gh", ["pr", "comment", String(target.number), "--repo", `${target.owner}/${target.repository}`, "--body-file", bodyFile], { encoding: "utf8" });
    const url = output.trim().split(/\r?\n/).at(-1);
    if (!url?.startsWith(`https://github.com/${target.owner}/${target.repository}/pull/${target.number}#`)) {
      throw new Error("GitHub did not return the durable review record permalink");
    }
    const posted = readPullRequest(target.owner, target.repository, target.number);
    const record = posted.comments.find((comment) => comment.url === url);
    if (posted.headRefOid.toLowerCase() !== expected.headRefOid.toLowerCase() || posted.body !== expected.body || latestVerdictIdentity(posted, target) !== expectedVerdictIdentity || record?.author?.login?.toLowerCase() !== actor || record.body !== body) {
      throw new Error("PR head, body, verdict, or durable record changed while posting the review record");
    }
    return url;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main(argv: string[] = process.argv.slice(2)): void {
  let afterPrBodyFix = false;
  let beforeBodyFile: string | null = null;
  let rebaselineReason: string | null = null;
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--after-pr-body-fix") {
      if (afterPrBodyFix) {
        process.stderr.write("--after-pr-body-fix may be specified only once\n");
        process.exitCode = 2;
        return;
      }
      afterPrBodyFix = true;
    } else if (argv[index] === "--before-body-file") {
      if (beforeBodyFile || !argv[index + 1]) {
        process.stderr.write("--before-body-file requires a path and may be specified only once\n");
        process.exitCode = 2;
        return;
      }
      beforeBodyFile = argv[++index];
    } else if (argv[index] === "--rebaseline") {
      if (rebaselineReason !== null || !argv[index + 1]) {
        process.stderr.write("--rebaseline requires a reason and may be specified only once\n");
        process.exitCode = 2;
        return;
      }
      rebaselineReason = argv[++index].trim();
      if (!rebaselineReason || /[\r\n]/.test(rebaselineReason) || rebaselineReason.length > 500) {
        process.stderr.write("--rebaseline reason must be one non-empty line of at most 500 characters\n");
        process.exitCode = 2;
        return;
      }
    } else if (argv[index].startsWith("--")) {
      process.stderr.write(`unknown option: ${argv[index]}\n`);
      process.exitCode = 2;
      return;
    } else {
      positional.push(argv[index]);
    }
  }
  if (positional.length !== 1 || afterPrBodyFix !== (beforeBodyFile !== null) || (afterPrBodyFix && rebaselineReason !== null)) {
    process.stderr.write("usage: bun tooling/review-gate-autosend/review-gate-autosend.ts [--after-pr-body-fix --before-body-file <PATH>] [--rebaseline <reason>] <PR_URL>\n");
    process.exitCode = 2;
    return;
  }

  let pullRequestUrl: string;
  let target: ReturnType<typeof parsePullRequestUrl>;
  try {
    target = parsePullRequestUrl(positional[0]);
    pullRequestUrl = positional[0];
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }

  process.stdout.write(`PR URL: ${pullRequestUrl}\n`);
  try {
    const launchMode = process.env.TRACER_REVIEW_LAUNCH ?? "auto";
    if (launchMode !== "auto" && launchMode !== "manual") {
      throw new Error("TRACER_REVIEW_LAUNCH must be auto or manual");
    }
    reviewerLogins();
    const pullRequest = readPullRequest(target.owner, target.repository, target.number);
    const gate = latestConformingGateComment(pullRequest.comments, { pullRequestNumber: target.number });
    const currentGate = gate?.headSha === pullRequest.headRefOid.toLowerCase() ? gate : null;
    let evidenceUrl: string | null = null;
    if (afterPrBodyFix) {
      const previousVerdict = commentForGate(pullRequest.comments, gate);
      const targets = previousVerdict ? parseGateReviewMetadata(previousVerdict.body)?.blockingTargets : null;
      if (!currentGate || currentGate.verdict !== "needs-fix" || targets?.length !== 1 || targets[0] !== "PR body") {
        throw new Error("--after-pr-body-fix requires a trusted current-head needs-fix verdict whose sole blocker is PR body");
      }
      if (!gate || !previousVerdict?.url) throw new Error("The prior trusted verdict has no permalink");
      const priorVerdictIdentity = identityKey(verdictRecordIdentity(previousVerdict, gate.headSha));
      const actor = currentActor();
      const beforeBody = readFileSync(beforeBodyFile!, "utf8");
      if (beforeBody === pullRequest.body) throw new Error("The saved PR body is unchanged; no correction evidence was recorded");
      const beforeHash = createHash("sha256").update(beforeBody).digest("hex");
      const afterHash = createHash("sha256").update(pullRequest.body).digest("hex");
      evidenceUrl = publishRecord(target, `<!-- review-gate-body-correction:${pullRequest.headRefOid}:${priorVerdictIdentity}:${beforeHash}:${afterHash} -->\n## Verified Review Gate PR-body correction\n\n- Prior trusted verdict: ${previousVerdict.url}\n- Reviewed head: ${pullRequest.headRefOid}\n- Previous PR body SHA-256: ${beforeHash}\n- Corrected PR body SHA-256: ${afterHash}\n- Record author: ${actor}\n- Exact changed lines are HTML-escaped below.\n\n${bodyDifference(beforeBody, pullRequest.body)}`, pullRequest, priorVerdictIdentity, actor);
      process.stdout.write(`Verified PR-body correction evidence: ${evidenceUrl}\n`);
    }

    if (rebaselineReason !== null) {
      if (!currentGate) throw new Error("--rebaseline requires a trusted conforming verdict for the current head to override");
      const priorVerdict = commentForGate(pullRequest.comments, gate);
      if (!gate || !priorVerdict?.url) throw new Error("The current trusted verdict has no permalink");
      const priorVerdictIdentity = identityKey(verdictRecordIdentity(priorVerdict, gate.headSha));
      const actor = currentActor();
      evidenceUrl = publishRecord(target, `<!-- review-gate-rebaseline:${pullRequest.headRefOid}:${priorVerdictIdentity}:${createHash("sha256").update(rebaselineReason).digest("hex")} -->\n## Operator Review Gate rebaseline request\n\n- Overridden trusted verdict: ${priorVerdict.url}\n- Reviewed head: ${pullRequest.headRefOid}\n- Record author: ${actor}\n- Required verdict field: \`rebaseline-reason: ${rebaselineReason}\`\n\nReason: ${rebaselineReason}`, pullRequest, priorVerdictIdentity, actor);
      process.stdout.write(`Operator rebaseline reason recorded: ${rebaselineReason}\n`);
      process.stdout.write(`Rebaseline request record: ${evidenceUrl}\n`);
    } else if (currentGate && !afterPrBodyFix) {
      process.stdout.write(`Current Review Gate verdict: ${currentGate.verdict}\n`);
      process.stdout.write(`Next action: ${nextActionFor(pullRequest.comments, currentGate)}\n`);
      return;
    }

    const requestId = createHash("sha256").update(`${target.owner.toLowerCase()}/${target.repository.toLowerCase()}#${target.number}:${pullRequest.headRefOid.toLowerCase()}:${lastUnparseableMarker(pullRequest.comments, pullRequest.headRefOid, target.number)}:${evidenceUrl ?? ""}:${rebaselineReason ?? ""}`).digest("hex");
    const prompt = `@review-gate ${pullRequestUrl}${rebaselineReason === null ? "" : `\n\nOperator rebaseline reason: ${rebaselineReason}\nRecord this exact reason in the verdict as \`rebaseline-reason: ${rebaselineReason}\`.`}${evidenceUrl === null ? "" : `\n\nVerified correction record: ${evidenceUrl}`}`;
    const query = new URLSearchParams({ q: prompt });
    const manualUrl = `https://chatgpt.com/?${query.toString()}`;
    if (launchMode === "auto") {
      query.set("autosend", "1");
      query.set("head", pullRequest.headRefOid.toLowerCase());
      query.set("request", requestId);
      execFileSync("open", ["-g", `https://chatgpt.com/?${query.toString()}`], { stdio: "ignore" });
      process.stdout.write("Review Gate opened in the background; submission is limited to once per PR head and request.\n");
    } else {
      process.stdout.write("Review Gate pending; manual mode did not open a browser or submit a prompt.\n");
      process.stdout.write(`Open manually when ready: ${manualUrl}\n`);
      process.stdout.write("Open the URL in a fresh Review Gate conversation and submit the prompt.\n");
    }
  } catch (error) {
    process.stderr.write(`Unable to request the current Review Gate review: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main();

export { main, nextActionFor, parsePullRequestUrl };
