import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { escapeHtml, formatPrBodyCorrectionRecord, unescapeHtml, verifyPrBodyCorrectionRecord } from "./pr-body-correction-record";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const verdictIdentity = "f".repeat(64);
const verdictUrl = "https://github.com/acme/repo/pull/98#issuecomment-1";
const beforeBody = "Head: <old> & stale\n\nAfter PR body:\nquoted label";
const afterBody = "Head: <new> & fresh > old";
const base = { headSha, verdictIdentity, verdictUrl, actor: "agent" };
const verifyBase = { ...base, actualBeforeBody: beforeBody };

describe("PR-body correction record", () => {
  test("formats exactly the record review-gate-autosend has always published", () => {
    const legacyEscape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const beforeHash = sha256(beforeBody);
    const afterHash = sha256(afterBody);
    const legacy = `<!-- review-gate-body-correction:${headSha}:${verdictIdentity}:${beforeHash}:${afterHash} -->\n## Verified Review Gate PR-body correction\n\n- Prior trusted verdict: ${verdictUrl}\n- Reviewed head: ${headSha}\n- Previous PR body SHA-256: ${beforeHash}\n- Corrected PR body SHA-256: ${afterHash}\n- Record author: agent\n- Exact changed lines are HTML-escaped below.\n\n${legacyEscape(`Before PR body:\n${beforeBody}\n\nAfter PR body:\n${afterBody}`)}`;
    expect(formatPrBodyCorrectionRecord({ ...base, beforeBody, afterBody })).toBe(legacy);
  });

  test("round-trips escaping", () => {
    const text = "a < b && c > d &amp; e";
    expect(unescapeHtml(escapeHtml(text))).toBe(text);
  });

  test("verifies a record against the live body, including CRLF storage and a trailing newline", () => {
    const record = formatPrBodyCorrectionRecord({ ...base, beforeBody, afterBody });
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, liveBody: afterBody })).toBe(true);
    expect(verifyPrBodyCorrectionRecord(`${record}\n`, { ...verifyBase, liveBody: afterBody })).toBe(true);
    expect(verifyPrBodyCorrectionRecord(record.replace(/\n/g, "\r\n"), { ...verifyBase, liveBody: afterBody })).toBe(true);
    const crlfBefore = beforeBody.replace(/\n/g, "\r\n");
    const crlfRecord = formatPrBodyCorrectionRecord({ ...base, beforeBody: crlfBefore, afterBody }).replace(/\r\n/g, "\n");
    expect(verifyPrBodyCorrectionRecord(crlfRecord, { ...verifyBase, liveBody: afterBody })).toBe(true);
  });

  test("rejects records that do not match the expected verdict, author, or live body", () => {
    const record = formatPrBodyCorrectionRecord({ ...base, beforeBody, afterBody });
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, liveBody: "other body" })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, liveBody: "   " })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, verdictIdentity: "e".repeat(64), liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, verdictUrl: "https://github.com/acme/repo/pull/98#issuecomment-2", liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, actor: "someone-else", liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...verifyBase, headSha: "b".repeat(40), liveBody: afterBody })).toBe(false);
  });

  test("rejects empty, unchanged, non-canonical, or hash-mismatched snapshots", () => {
    expect(verifyPrBodyCorrectionRecord(formatPrBodyCorrectionRecord({ ...base, beforeBody: "", afterBody }), { ...verifyBase, liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(formatPrBodyCorrectionRecord({ ...base, beforeBody: afterBody, afterBody }), { ...verifyBase, liveBody: afterBody })).toBe(false);
    const record = formatPrBodyCorrectionRecord({ ...base, beforeBody, afterBody });
    expect(verifyPrBodyCorrectionRecord(record.replace("&lt;old&gt;", "<old>"), { ...verifyBase, liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record.replace("&lt;old&gt;", "&lt;tampered&gt;"), { ...verifyBase, liveBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record.replace(sha256(beforeBody), "1".repeat(64)), { ...verifyBase, liveBody: afterBody })).toBe(false);
  });

  test("binds the before snapshot to the body the caller captured before the pass", () => {
    const record = formatPrBodyCorrectionRecord({ ...base, beforeBody, afterBody });
    // GitHub may hand back the captured pre-pass body with CRLF line endings.
    expect(verifyPrBodyCorrectionRecord(record, { ...base, liveBody: afterBody, actualBeforeBody: beforeBody.replace(/\n/g, "\r\n") })).toBe(true);
    // Gate 329 round-2: a self-consistent record whose before snapshot was never the live body.
    expect(verifyPrBodyCorrectionRecord(record, { ...base, liveBody: afterBody, actualBeforeBody: afterBody })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...base, liveBody: afterBody, actualBeforeBody: "Head: <older> & different" })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...base, liveBody: afterBody, actualBeforeBody: "" })).toBe(false);
    expect(verifyPrBodyCorrectionRecord(record, { ...base, liveBody: afterBody, actualBeforeBody: null as unknown as string })).toBe(false);
  });
});
