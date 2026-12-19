import { readFileSync } from "node:fs";

import { parseGateComment, reviewerLogins } from "./verdict";

type ApiComment = {
  id: number;
  user: { login: string } | null;
  body: string;
  created_at: string;
  updated_at?: string;
  html_url?: string;
};

const pullRequestNumber = Number(process.argv[2]);
if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
  throw new Error("A valid pull request number is required");
}

const apiComments = JSON.parse(readFileSync(0, "utf8")) as ApiComment[];
const comments = apiComments.map((comment) => ({
  id: comment.id,
  author: comment.user,
  body: comment.body,
  createdAt: comment.created_at,
  updatedAt: comment.updated_at ?? comment.created_at,
  url: comment.html_url ?? null,
}));
reviewerLogins();
const selected = parseGateComment(comments, { pullRequestNumber });
const parsedVerdict = selected.kind === "parsed" ? selected.verdict : null;
const selectedComment = selected.kind === "parsed"
  ? comments.find((comment) => comment.id === selected.verdict.commentId) ?? null
  : selected.kind === "invalid" ? selected.comment : null;

process.stdout.write(`${JSON.stringify({
  status: selected.kind === "none" ? "none" : parsedVerdict ? "valid" : "invalid",
  commentId: selected.kind === "none" ? null : selected.kind === "parsed" ? selected.verdict.commentId : selected.comment.id ?? null,
  commentUrl: selected.kind === "none" ? null : selected.kind === "parsed" ? selected.verdict.commentUrl : selected.comment.url ?? null,
  createdAt: selectedComment?.createdAt ?? null,
  updatedAt: selectedComment?.updatedAt ?? selectedComment?.createdAt ?? null,
  lastEditedAt: selectedComment?.updatedAt ?? selectedComment?.createdAt ?? null,
  verdict: parsedVerdict?.verdict ?? null,
  headSha: parsedVerdict?.headSha ?? null,
  reviewRound: parsedVerdict?.reviewRound ?? null,
  reviewedFiles: parsedVerdict?.reviewedFiles ?? null,
})}\n`);
