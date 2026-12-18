import { posix } from "node:path";

import { parseGateBody, parseGateFindingRow, parseGateReviewMetadata, targetNamedInLocation } from "./verdict";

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
  repositoryFiles?: readonly string[];
};

function validTrustedReviewerLogins(logins: readonly string[]): Set<string> {
  return new Set(logins.map((login) => login.trim().toLowerCase()).filter(Boolean));
}

// A target that is not proven to exist as a file by tree evidence must carry an explicit
// file type. An internal dot alone is not enough: `docs.v2` or `api.v1` name directories
// as often as files. Matching is case-insensitive on the final suffix.
const RECOGNIZED_FILE_EXTENSIONS = new Set([
  "astro", "bash", "bat", "c", "cc", "cfg", "cjs", "conf", "cpp", "cs", "css", "csv", "cts", "dart", "env",
  "gif", "go", "gql", "gradle", "graphql", "h", "hpp", "htm", "html", "ini", "ipynb", "java", "jpeg", "jpg",
  "js", "json", "json5", "jsonc", "jsonl", "jsx", "kt", "kts", "less", "lock", "lua", "md", "mdx", "mjs",
  "mts", "ndjson", "php", "pl", "plist", "png", "properties", "proto", "ps1", "py", "pyi", "r", "rb", "rs",
  "rst", "sass", "scala", "scss", "sh", "sql", "svelte", "svg", "swift", "tf", "toml", "ts", "tsv", "tsx",
  "txt", "vue", "wasm", "webp", "xml", "yaml", "yml", "zsh",
]);

function recognizedFileTarget(target: string): boolean {
  const name = target.slice(target.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && RECOGNIZED_FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

function actionableTargetIssue(target: string, repositoryFiles?: readonly string[]): string | null {
  const baseDetail = `blocking-set target ${JSON.stringify(target)} is not an actionable repo-relative file path or PR body`;
  if (target === PR_BODY_TARGET) return null;
  if (!target || target !== target.trim()) return baseDetail;
  if (target.includes("\\") || target.includes("\0") || /[\r\n]/.test(target)) return baseDetail;
  if (target.startsWith("/") || target.startsWith("~") || target.endsWith("/")) return baseDetail;
  if (target.includes("//") || /[*?[\]{}]/.test(target)) return baseDetail;
  // A ledger area cell is pipe-delimited, so a target containing a pipe could never be matched
  // by a disposition-ledger row and its fix would never count as done.
  if (target.includes("|")) return `${baseDetail}: target contains a pipe, which a disposition-ledger area cell cannot carry`;
  const parts = target.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return baseDetail;
  if (posix.normalize(target) !== target) return baseDetail;

  if (repositoryFiles !== undefined) {
    const files = new Set<string>();
    const directories = new Set<string>();
    for (const entry of repositoryFiles) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const isDirectoryEntry = trimmed.endsWith("/");
      const normalized = posix.normalize(trimmed.replace(/^\.\//, "").replace(/\/+$/, ""));
      if (!normalized || normalized === "." || normalized.startsWith("../")) continue;
      if (isDirectoryEntry) {
        directories.add(normalized);
      } else {
        files.add(normalized);
      }
      const segments = normalized.split("/");
      for (let index = 1; index < segments.length; index += 1) directories.add(segments.slice(0, index).join("/"));
    }
    if (directories.has(target)) return `${baseDetail}: target names an existing directory`;
    if (files.has(target)) return null;
    // A path under an existing file can never be created: the parent would have to be a directory.
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join("/");
      if (files.has(parent)) return `${baseDetail}: parent path ${JSON.stringify(parent)} is an existing file, so the target cannot be created under it`;
    }
    if (!recognizedFileTarget(target)) return `${baseDetail}: target is not in the repository tree and has no recognized file type, so it could name a bare directory; name an intended tracked file path`;
    return null;
  }

  if (!recognizedFileTarget(target)) return `${baseDetail}: target has no recognized file type and no repository tree evidence, so it could name a bare directory`;
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A recognized suffix is file evidence only until the finding itself says otherwise. When the
// reviewer's wording calls an untracked target (by its path or its final segment) a directory or
// folder, or writes it with a trailing slash, the target is ambiguous and must not authorize
// gate-derived edits.
function wordingNamesTargetAsDirectory(wording: string, target: string): boolean {
  const text = wording.replace(/`/g, "");
  const name = target.slice(target.lastIndexOf("/") + 1);
  const kind = "(?:sub)?(?:directory|directories|folder|folders|dir)";
  return [...new Set([target, name])].some((candidate) => {
    const t = `(?<![\\w.\\-])${escapeRegExp(candidate)}`;
    const end = "/?(?![\\w/-]|\\.\\w)";
    return [
      // "docs.md directory", "docs.md/ subfolder"
      `${t}/?\\s+${kind}\\b`,
      // "docs.md as a directory", "docs.md must be a directory", "docs.md (a directory)", "docs.md, a folder"
      `${t}/?[\\s(,]+(?:(?:as|is|must|should|will|be|become|becomes|not|to)\\s+){0,3}(?:a|an)\\s+(?:new\\s+|empty\\s+)?${kind}\\b`,
      // "the directory docs.md", "create folder docs.md", "a new directory, docs.md": the
      // directory word must introduce the target itself, not a different directory's name.
      `(?<![\\w-])(?:a|an|the|new|missing|empty|create|add|make|mkdir)\\s+(?:(?:new|missing|empty)\\s+)*${kind},?\\s+(?:named\\s+|called\\s+)?${t}${end}`,
      `\\b${kind}\\s+(?:named|called)\\s+${t}${end}`,
      // "docs.md/" written with a trailing slash
      `${t}/`,
    ].some((pattern) => new RegExp(pattern, "i").test(text));
  });
}

function trackedFileSet(repositoryFiles: readonly string[] | undefined): Set<string> {
  const files = new Set<string>();
  for (const entry of repositoryFiles ?? []) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.endsWith("/")) continue;
    files.add(posix.normalize(trimmed.replace(/^\.\//, "")));
  }
  return files;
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
      const parsedRow = parseGateFindingRow(line);
      if (!parsedRow) {
        issues.push({
          code: "malformed-finding",
          detail: `unparseable finding row in ${section.name}: ${line}`,
        });
        continue;
      }
      const { severity, location, finding } = parsedRow;
      const disposition = parsedRow.disposition;
      if (!CANONICAL_DISPOSITIONS.has(disposition)) {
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
  const repositoryFiles = input.repositoryFiles;
  for (const target of blockingTargets) {
    if (seenTargets.has(target)) {
      issues.push({ code: "duplicate-target", target, detail: `blocking-set lists duplicate target ${target}` });
    }
    seenTargets.add(target);
    const targetIssue = actionableTargetIssue(target, repositoryFiles);
    if (targetIssue !== null) {
      issues.push({ code: "invalid-target", target, detail: targetIssue });
    }
  }

  const parsedFindings = parseFindingRows(body);
  issues.push(...parsedFindings.issues);
  const trackedFiles = trackedFileSet(repositoryFiles);
  const rows = parsedFindings.rows.map((row) => {
    const targets = blockingTargets.filter((target) => targetNamedInLocation(row.location, target));
    row.targets = targets;
    row.sourceId = `gate ${input.permalink}#finding-${row.findingNumber}`;
    if (row.originalDisposition === "fix-now") {
      for (const target of targets) {
        if (target === PR_BODY_TARGET || trackedFiles.has(target)) continue;
        if (wordingNamesTargetAsDirectory(`${row.location} ${row.finding}`, target)) {
          issues.push({
            code: "ambiguous-target",
            findingNumber: row.findingNumber,
            location: row.location,
            target,
            detail: `fix-now finding ${row.findingNumber} describes untracked target ${JSON.stringify(target)} as a directory, so its file suffix is not evidence of an intended file`,
          });
        }
      }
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
