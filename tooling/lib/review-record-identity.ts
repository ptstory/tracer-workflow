import { createHash } from "node:crypto";

import type { Comment } from "./verdict";

type VerdictRecordIdentity = { author: string; bodyHash: string; commentedAt: string; url: string; headSha: string };

function verdictRecordIdentity(comment: Comment, headSha: string): VerdictRecordIdentity {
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

export type { VerdictRecordIdentity };
export { identityKey, verdictRecordIdentity };
