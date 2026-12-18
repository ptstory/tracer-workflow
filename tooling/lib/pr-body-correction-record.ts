import { createHash } from "node:crypto";

// Shared by the writer (review-gate-autosend --after-pr-body-fix) and the verifier
// (review-gate-eligibility), so a record is only accepted if it is byte-for-byte
// what the writer would have produced for the cited verdict and the live PR body.

const RECORD_HEADING = "## Verified Review Gate PR-body correction";
const SNAPSHOT_NOTE = "- Exact changed lines are HTML-escaped below.";
const BEFORE_LABEL = "Before PR body:\n";
const AFTER_SEPARATOR = "\n\nAfter PR body:\n";

export type PrBodyCorrectionRecordInput = {
  headSha: string;
  verdictIdentity: string;
  verdictUrl: string;
  actor: string;
  beforeBody: string;
  afterBody: string;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unescapeHtml(value: string): string {
  return value.replace(/&(lt|gt|amp);/g, (_, entity: string) => (entity === "lt" ? "<" : entity === "gt" ? ">" : "&"));
}

function snapshotRecord(beforeBody: string, afterBody: string): string {
  return escapeHtml(`${BEFORE_LABEL}${beforeBody}${AFTER_SEPARATOR}${afterBody}`);
}

function recordHeader(input: Omit<PrBodyCorrectionRecordInput, "beforeBody" | "afterBody">, beforeHash: string, afterHash: string): string {
  return `<!-- review-gate-body-correction:${input.headSha}:${input.verdictIdentity}:${beforeHash}:${afterHash} -->\n${RECORD_HEADING}\n\n- Prior trusted verdict: ${input.verdictUrl}\n- Reviewed head: ${input.headSha}\n- Previous PR body SHA-256: ${beforeHash}\n- Corrected PR body SHA-256: ${afterHash}\n- Record author: ${input.actor}\n${SNAPSHOT_NOTE}\n\n`;
}

function formatPrBodyCorrectionRecord(input: PrBodyCorrectionRecordInput): string {
  return `${recordHeader(input, sha256(input.beforeBody), sha256(input.afterBody))}${snapshotRecord(input.beforeBody, input.afterBody)}`;
}

function hashMatches(text: string, expected: string): boolean {
  // GitHub may store a body with CRLF line endings; the snapshot in a comment is read back with LF.
  return sha256(text) === expected || sha256(text.replace(/\n/g, "\r\n")) === expected;
}

// Verifies a posted record against values the caller already trusts: the cited verdict's
// identity and permalink, the reviewed head, the record author, the live PR body, and the
// PR body the caller captured itself before the fix pass ran. A record is never its own
// evidence for the previous body: the recovered before snapshot must equal the captured one,
// and the captured body must really differ from the live one.
// The before snapshot is recovered by stripping the known after-tail, so a before body
// that itself contains the "After PR body:" label cannot shift the split.
function verifyPrBodyCorrectionRecord(
  recordBody: string,
  expected: Omit<PrBodyCorrectionRecordInput, "beforeBody" | "afterBody"> & { liveBody: string; actualBeforeBody: string },
): boolean {
  const record = recordBody.replace(/\r\n/g, "\n");
  const liveBody = expected.liveBody.replace(/\r\n/g, "\n");
  if (typeof expected.actualBeforeBody !== "string") return false;
  const actualBeforeBody = expected.actualBeforeBody.replace(/\r\n/g, "\n");
  if (!liveBody.trim() || !actualBeforeBody.trim() || actualBeforeBody === liveBody) return false;
  const marker = record.match(/^<!-- review-gate-body-correction:[0-9a-f]{40}:[0-9a-f]{64}:([0-9a-f]{64}):([0-9a-f]{64}) -->\n/);
  if (!marker) return false;
  const [, beforeHash, afterHash] = marker;
  if (beforeHash === afterHash || !hashMatches(liveBody, afterHash)) return false;

  const header = recordHeader(expected, beforeHash, afterHash);
  if (!record.startsWith(header)) return false;
  const snapshots = record.slice(header.length).trimEnd();
  const afterTail = escapeHtml(`${AFTER_SEPARATOR}${liveBody}`).trimEnd();
  const beforeLabel = escapeHtml(BEFORE_LABEL);
  if (snapshots.length <= beforeLabel.length + afterTail.length ||
    !snapshots.startsWith(beforeLabel) || !snapshots.endsWith(afterTail)) return false;
  const escapedBefore = snapshots.slice(beforeLabel.length, snapshots.length - afterTail.length);
  const beforeBody = unescapeHtml(escapedBefore);
  // Reject non-canonical escaping (raw markup, or entities the writer would never emit).
  if (escapeHtml(beforeBody) !== escapedBefore || !beforeBody.trim()) return false;
  return beforeBody === actualBeforeBody && beforeBody !== liveBody && hashMatches(beforeBody, beforeHash);
}

export { escapeHtml, formatPrBodyCorrectionRecord, unescapeHtml, verifyPrBodyCorrectionRecord };
