import { posix } from "node:path";

import { parseGateBody, parseGateReviewMetadata } from "./verdict";

const PR_BODY_TARGET = "PR body";
const CANONICAL_DISPOSITIONS = new Set([
  "fix-now",
  "follow-up-issue",
  "defer",
  "reject",
  "needs-human",
]);

type FindingSection = "Standards" | "Spec";

type GateFindingLedgerRow = {
  sourceId: string;
  findingNumber: number;
  section: FindingSection;
  severity: string;
  originalDisposition: string;
  location: string;
  targets: string[];
  finding: string;
  candidate: boolean;
};

type GateFindingLedgerIssue = {
  code:
    | "invalid-target"
    | "duplicate-target"
    | "malformed-finding"
    | "missing-target"
    | "ambiguous-target"
    | "unmatched-blocking-target";
  detail: string;
  findingNumber?: number;
  location?: string;
  target?: string;
};

type GateFindingLedgerResult =
  | { kind: "not-authorized"; reason: "untrusted" | "stale" | "state" | "malformed"; detail: string; state?: string }
  | { kind: "unresolved"; issues: GateFindingLedgerIssue[]; rows: GateFindingLedgerRow[] }
  | { kind: "ok"; rows: GateFindingLedgerRow[]; blockingTargets: string[] };

type BuildGateFindingLedgerInput = {
  body: string;
  permalink: string;
  authorLogin: string | null | undefined;
  trustedReviewerLogins: readonly string[];
  prHeadSha: string;
};

function validTrustedReviewerLogins(logins: readonly string[]): Set<string> {
  return new Set(logins.map((login) => login.trim().toLowerCase()).filter(Boolean));
}

function isActionableTarget(target: string): boolean {
  if (target === PR_BODY_TARGET) return true;
  if (!target || target !== target.trim()) return false;
  if (target.includes("\\") || target.includes("\0") || /[\r\n]/.test(target)) return false;
  if (target.startsWith("/") || target.startsWith("~") || target.endsWith("/")) return false;
  if (target.includes("//") || /[*?[\]{}]/.test(target)) return false;
  const parts = target.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  return posix.normalize(target) === target;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function targetNamedInLocation(location: string, target: string): boolean {
  const normalized = location.replace(/`/g, "");
  if (target === PR_BODY_TARGET) {
    return /(?:^|[^A-Za-z0-9_./-])PR body(?=$|[^A-Za-z0-9_./-])/.test(normalized);
  }
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_./-])${escapeRegExp(target)}(?=$|[^A-Za-z0-9_./-])`);
  return pattern.test(normalized);
}

function rawFindingSections(body: string): Array<{ name: FindingSection; text: string }> {
  const headingMatches = [...body.matchAll(/^### (Standards|Spec)\s*$/gm)];
  const allHeadingIndexes = [...body.matchAll(/^### /gm)].map((match) => match.index ?? -1);
  return headingMatches.map((match) => {
    const start = (match.index ?? 0) + match[0].length;
    const nextHeading = allHeadingIndexes.find((index) => index > (match.index ?? -1)) ?? body.length;
    return { name: match[1] as FindingSection, text: body.slice(start, nextHeading) };
  });
}

function parseFindingRows(body: string): { rows: GateFindingLedgerRow[]; issues: GateFindingLedgerIssue[] } {
  const rows: GateFindingLedgerRow[] = [];
  const issues: GateFindingLedgerIssue[] = [];
  const sections = rawFindingSections(body);

  for (const section of sections) {
    for (const rawLine of section.text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line === "- No blocking findings.") continue;
      const match = line.match(/^[-*] (?:\*\*)?\[([^\]]+)\] \[([^\]]+)\] (.+?)(?:\*\*)?\s+—\s+(.+?)\s*$/);
      if (!match) {
        issues.push({
          code: "malformed-finding",
          detail: `unparseable finding row in ${section.name}: ${line}`,
        });
        continue;
      }
      const severity = match[1].trim();
      const disposition = match[2].trim();
      const location = match[3].trim();
      const finding = match[4].trim();
      if (!severity || !location || !finding || !CANONICAL_DISPOSITIONS.has(disposition)) {
        issues.push({
          code: "malformed-finding",
          detail: `invalid finding row in ${section.name}: ${line}`,
        });
        continue;
      }
      rows.push({
        sourceId: "",
        findingNumber: rows.length + 1,
        section: section.name,
        severity,
        originalDisposition: disposition,
        location,
        targets: [],
        finding,
        candidate: disposition === "fix-now",
      });
    }
  }

  return { rows, issues };
}

function buildGateFindingLedger(input: BuildGateFindingLedgerInput): GateFindingLedgerResult {
  const logins = validTrustedReviewerLogins(input.trustedReviewerLogins);
  if (logins.size === 0) {
    return { kind: "not-authorized", reason: "untrusted", detail: "no trusted reviewer logins are configured" };
  }
  const author = (input.authorLogin ?? "").trim().toLowerCase();
  if (!author || !logins.has(author)) {
    return { kind: "not-authorized", reason: "untrusted", detail: "verdict author is not in the reviewer allowlist" };
  }

  const body = input.body.replace(/\r\n/g, "\n");
  const parsed = parseGateBody(body, new Date().toISOString());
  if (!parsed) {
    return { kind: "not-authorized", reason: "malformed", detail: "verdict is not a conforming review-gate comment" };
  }
  if (parsed.headSha !== input.prHeadSha) {
    return {
      kind: "not-authorized",
      reason: "stale",
      detail: `verdict head ${parsed.headSha} does not match PR head ${input.prHeadSha}`,
    };
  }
  if (parsed.verdict !== "needs-fix") {
    return {
      kind: "not-authorized",
      reason: "state",
      state: parsed.verdict,
      detail: `verdict state ${parsed.verdict} cannot authorize gate-derived edits`,
    };
  }

  const metadata = parseGateReviewMetadata(body);
  if (!metadata || metadata.blockingTargets === null) {
    return { kind: "not-authorized", reason: "malformed", detail: "verdict has no parseable blocking-set" };
  }
  const blockingTargets = metadata.blockingTargets;
  const issues: GateFindingLedgerIssue[] = [];
  const seenTargets = new Set<string>();
  for (const target of blockingTargets) {
    if (seenTargets.has(target)) {
      issues.push({ code: "duplicate-target", target, detail: `blocking-set lists duplicate target ${target}` });
    }
    seenTargets.add(target);
    if (!isActionableTarget(target)) {
      issues.push({ code: "invalid-target", target, detail: `blocking-set target ${JSON.stringify(target)} is not an actionable repo-relative file path or PR body` });
    }
  }

  const parsedFindings = parseFindingRows(body);
  issues.push(...parsedFindings.issues);
  const rows = parsedFindings.rows.map((row) => {
    const targets = blockingTargets.filter((target) => targetNamedInLocation(row.location, target));
    row.targets = targets;
    row.sourceId = `gate ${input.permalink}#finding-${row.findingNumber}`;
    if (row.originalDisposition === "fix-now") {
      if (targets.length === 0) {
        const directoryLike = /(?:^|[\s,`])(?:[^\s,`]+\/)(?=$|[\s,`])/.test(row.location.replace(/`/g, ""));
        issues.push({
          code: directoryLike ? "ambiguous-target" : "missing-target",
          findingNumber: row.findingNumber,
          location: row.location,
          detail: directoryLike
            ? `fix-now finding ${row.findingNumber} names a directory-like location instead of an actionable repo-relative file target`
            : `fix-now finding ${row.findingNumber} does not name a blocking-set target`,
        });
      }
    }
    return row;
  });

  for (const target of blockingTargets) {
    const covered = rows.some((row) => row.candidate && row.targets.includes(target));
    if (!covered && !issues.some((issue) => issue.code === "unmatched-blocking-target" && issue.target === target)) {
      issues.push({
        code: "unmatched-blocking-target",
        target,
        detail: `blocking-set target ${target} has no matching fix-now finding`,
      });
    }
  }

  if (issues.length > 0) return { kind: "unresolved", issues, rows };
  return { kind: "ok", rows, blockingTargets };
}

export type { BuildGateFindingLedgerInput, GateFindingLedgerIssue, GateFindingLedgerResult, GateFindingLedgerRow };
export { buildGateFindingLedger, PR_BODY_TARGET };
