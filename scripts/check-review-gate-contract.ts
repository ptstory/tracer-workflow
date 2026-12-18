#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { formatCheckDiagnostic } from "./check-diagnostic";
import { buildGateFindingLedger } from "../tooling/lib/gate-finding-ledger";

type Issue = {
  file: string;
  field: string;
  message: string;
};

type VerdictState = "merge-candidate" | "needs-fix" | "needs-human" | "blocked";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const contractPath = resolve(repoRoot, "skills/review-gate/references/verdict-contract.md");
const examplesPath = resolve(repoRoot, "skills/review-gate/references/verdict-examples.md");
const promptPath = resolve(repoRoot, "skills/review-gate/PROMPT.md");
const gptPackagesRoot = resolve(repoRoot, "actions/review-gate-gpt");

function handoffSnippets(routeUnavailableSnippet: string): Array<{ field: string; snippet: string; message: string }> {
  return [
    {
      field: "fixer handoff",
      snippet: "### Fixer handoff",
      message: "missing needs-fix fixer handoff requirement",
    },
    {
      field: "fixer handoff routing source",
      snippet: "adopter's authoritative runtime-routing source",
      message: "missing adopter-specific routing-source boundary",
    },
    {
      field: "fixer handoff routing unavailable",
      snippet: routeUnavailableSnippet,
      message: "missing routing-unavailable fallback",
    },
    {
      field: "fixer handoff failed-head count",
      snippet: "distinct heads with substantive failed verdicts",
      message: "missing failed-head count definition",
    },
    {
      field: "fixer handoff failed-head count includes current verdict",
      snippet: "including the verdict being emitted",
      message: "missing rule that the failed-head count includes the verdict being emitted",
    },
    {
      field: "fixer handoff failed-head count prospective formula",
      snippet: "prior eligible distinct heads + 1",
      message: "missing prospective failed-head count formula",
    },
  ];
}

// #335: evidence must come from real inputs and from tests CI actually ran.
const EVIDENCE_RULE_SNIPPETS = [
  {
    field: "real response",
    snippet: "A PR that parses output from another service, tool, or export must show one real response it was run against or state that it is unverified.",
    message: "missing real-response rule for parsed external output",
  },
  {
    field: "real response",
    snippet: "A synthetic or hand-written fixture is not a real response.",
    message: "missing rule that synthetic fixtures are not real responses",
  },
  {
    field: "new test files",
    snippet: "A new test file that is absent from the current-head CI runner output is a `fix-now` finding, whatever local runs show.",
    message: "missing rule that new test files must appear in current-head CI output",
  },
];

const HANDOFF_SNIPPETS = handoffSnippets("`routing: unavailable`");
const PROMPT_HANDOFF_SNIPPETS = handoffSnippets("write `routing: unavailable`");
const CONTRACT_HANDOFF_ASSOCIATION = [
  "Every `needs-fix` verdict comment also carries, in its human-readable body, a handoff block",
  "including the verdict being emitted",
  "prior eligible distinct heads + 1",
];
const PROMPT_HANDOFF_ASSOCIATION = [
  "On every `needs-fix` verdict, add the `### Fixer handoff` block",
  "computed prospectively as prior eligible distinct heads + 1 for this head when this verdict is an eligible substantive failure",
];
const GPT_HANDOFF_ASSOCIATION = [
  "On every `needs-fix`, add a `### Fixer handoff` block",
  "Count prospectively: prior eligible distinct failed heads + 1 if eligible",
];

const HANDOFF_FIELDS = [
  "repository:",
  "issue:",
  "PR:",
  "harness:",
  "model:",
  "reasoning effort:",
  "session:",
  "substantive failed heads:",
  "routing rationale:",
] as const;

function handoffBlocks(blocks: string[]): string[] {
  return blocks.filter((block) => block.includes("### Fixer handoff"));
}

function validateHandoffAssociation(file: string, text: string, snippets: string[]): Issue[] {
  const issues: Issue[] = [];
  const normalizedText = normalizeWhitespace(text);
  for (const snippet of snippets) {
    if (!normalizedText.includes(normalizeWhitespace(snippet))) {
      issues.push({
        file,
        field: "fixer handoff",
        message: `missing needs-fix fixer handoff requirement: ${snippet}`,
      });
    }
  }
  return issues;
}

function validateHandoffExamples(blocks: string[], contractText: string, promptText: string): Issue[] {
  const issues: Issue[] = [];
  const file = "skills/review-gate/references/verdict-examples.md";
  const needsFixBlocks = blocks.filter((block) => block.startsWith("## review-gate: needs-fix"));
  const handoffs = handoffBlocks(needsFixBlocks);

  for (const [index, block] of needsFixBlocks.entries()) {
    const hasHandoff = handoffs.includes(block);
    const unavailable = block.includes("- routing: unavailable");
    const complete = HANDOFF_FIELDS.every((field) => block.includes(`- ${field}`));
    if (!hasHandoff || (!complete && !unavailable)) {
      issues.push({
        file,
        field: "fixer handoff",
        message: `needs-fix example ${index + 1}: missing complete fixer handoff or routing: unavailable fallback`,
      });
    }
    if (unavailable && !block.includes("- routing rationale:")) {
      issues.push({
        file,
        field: "fixer handoff",
        message: `needs-fix example ${index + 1}: routing: unavailable block missing routing rationale`,
      });
    }
    const closesMatch = block.match(/confirm Closes #(\d+) closed the issue/);
    const handoffIssueMatch = block.match(/-\s+issue:\s+#(\d+)\s+https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)/);
    if (closesMatch?.[1] !== handoffIssueMatch?.[1] || closesMatch?.[1] !== handoffIssueMatch?.[2]) {
      issues.push({
        file,
        field: "fixer handoff",
        message: `needs-fix example ${index + 1}: handoff issue reference inconsistent with Closes reference`,
      });
    }
  }

  if (!needsFixBlocks.some((block) => HANDOFF_FIELDS.every((field) => block.includes(`- ${field}`)))) {
    issues.push({ file, field: "fixer handoff", message: "missing complete needs-fix fixer handoff example" });
  }
  if (!needsFixBlocks.some((block) => block.includes("- routing: unavailable"))) {
    issues.push({ file, field: "fixer handoff", message: "missing routing: unavailable example" });
  }

  issues.push(
    ...validateTextSnippets("skills/review-gate/references/verdict-contract.md", contractText, HANDOFF_SNIPPETS),
  );
  issues.push(
    ...validateTextSnippets("skills/review-gate/PROMPT.md", promptText, PROMPT_HANDOFF_SNIPPETS),
  );
  issues.push(...validateHandoffAssociation("skills/review-gate/references/verdict-contract.md", contractText, CONTRACT_HANDOFF_ASSOCIATION));
  issues.push(...validateHandoffAssociation("skills/review-gate/PROMPT.md", promptText, PROMPT_HANDOFF_ASSOCIATION));

  return issues;
}

function comparePackageVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function extractGptInstructionsPath(readme: string): string | null {
  for (const line of readme.split("\n")) {
    if (!line.startsWith("|") || !line.includes("Instructions")) continue;
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      if (match[1].endsWith("custom-gpt-instructions.md")) return match[1];
    }
  }
  return null;
}

function currentGptInstructionsText(): { path: string; text: string } | null {
  const versions = readdirSync(gptPackagesRoot)
    .filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
    .sort(comparePackageVersions);
  const latest = versions.at(-1);
  if (!latest) return null;
  const readmePath = join(gptPackagesRoot, latest, "README.md");
  const instructionsRel = extractGptInstructionsPath(readText(readmePath));
  if (!instructionsRel) return null;
  return { path: instructionsRel, text: readText(resolve(repoRoot, instructionsRel)) };
}

function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function extractBulletFields(text: string, startMarker: string, endMarker: string): string[] {
  const start = text.indexOf(startMarker);
  if (start < 0) return [];

  const afterStart = start + startMarker.length;
  const end = text.indexOf(endMarker, afterStart);
  const section = text.slice(afterStart, end < 0 ? undefined : end);

  return Array.from(section.matchAll(/^\s*-\s+`([^`]+)`/gm), (match) => match[1].replace(/:$/, ""));
}

function extractMandatoryFieldsFromPrompt(text: string): string[] {
  const match = text.match(/The\s+([\s\S]*?)\s+lines are\s+mandatory\./);
  if (!match) return [];
  return Array.from(match[1].matchAll(/`([^`]+)`/g), (field) => field[1]);
}

function extractConditionalFieldsFromPrompt(text: string): string[] {
  if (!/rebaseline/.test(text) || !/omit it otherwise/i.test(text) || !/rebaseline-reason:/.test(text)) return [];
  return ["rebaseline", "rebaseline-reason"];
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function validateTextSnippets(
  file: string,
  text: string,
  snippets: Array<{ field: string; snippet: string; message: string }>,
): Issue[] {
  const issues: Issue[] = [];
  const normalizedText = normalizeWhitespace(text);

  for (const { field, snippet, message } of snippets) {
    if (!normalizedText.includes(normalizeWhitespace(snippet))) {
      issues.push({ file, field, message });
    }
  }

  return issues;
}

function parseCodeBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /```verdict\n([\s\S]*?)```/g;
  for (const match of text.matchAll(pattern)) {
    blocks.push(match[1].replace(/\n$/, ""));
  }
  return blocks;
}

function splitLines(block: string): string[] {
  return block.split("\n");
}

function isNonNegativeInteger(value: string): boolean {
  return /^(0|[1-9]\d*)$/.test(value);
}

function isRepoRelativePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.endsWith("/")) return false;
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.includes("//")) return false;
  for (const part of normalized.split("/")) {
    if (!part || part === "." || part === "..") return false;
  }
  const resolved = posix.normalize(normalized);
  return resolved === normalized && !resolved.startsWith("../") && resolved !== ".." && !isAbsolute(resolved);
}

function report(issues: Issue[]): void {
  for (const issue of issues) {
    console.error(`${issue.file}: ${formatCheckDiagnostic(`valid ${issue.field}`, issue.message, "correct the contract source and rerun the check")}`);
  }
}

function validateContractPrompt(contractFields: string[], contractConditional: string[], promptText: string): Issue[] {
  const issues: Issue[] = [];
  const mandatoryFields = extractMandatoryFieldsFromPrompt(promptText);
  const promptConditional = extractConditionalFieldsFromPrompt(promptText);

  if (contractFields.join(",") !== mandatoryFields.join(",")) {
    const missing = contractFields.filter((field) => !mandatoryFields.includes(field));
    const extra = mandatoryFields.filter((field) => !contractFields.includes(field));
    if (missing.length > 0) {
      for (const field of missing) {
        issues.push({
          file: "skills/review-gate/PROMPT.md",
          field,
          message: "missing mandatory field instruction",
        });
      }
    }
    if (extra.length > 0) {
      for (const field of extra) {
        issues.push({
          file: "skills/review-gate/PROMPT.md",
          field,
          message: "unexpected mandatory field instruction",
        });
      }
    }
  }

  if (contractConditional.join(",") !== promptConditional.join(",")) {
    const missing = contractConditional.filter((field) => !promptConditional.includes(field));
    const extra = promptConditional.filter((field) => !contractConditional.includes(field));
    if (missing.length > 0) {
      for (const field of missing) {
        issues.push({
          file: "skills/review-gate/PROMPT.md",
          field,
          message: "missing conditional field instruction",
        });
      }
    }
    if (extra.length > 0) {
      for (const field of extra) {
        issues.push({
          file: "skills/review-gate/PROMPT.md",
          field,
          message: "unexpected conditional field instruction",
        });
      }
    }
  }

  return issues;
}

function validateVerdictBlock(block: string, index: number, requiredFields: string[]): Issue[] {
  const issues: Issue[] = [];
  const file = "skills/review-gate/references/verdict-examples.md";
  const lines = splitLines(block);
  const marker = lines[0]?.trim();
  const verdictMatch = marker?.match(/^## review-gate:\s*(merge-candidate|needs-fix|needs-human|blocked)$/);

  if (!verdictMatch) {
    issues.push({
      file,
      field: `verdict block ${index + 1}`,
      message: "missing or malformed review-gate marker",
    });
    return issues;
  }

  const verdict = verdictMatch[1] as VerdictState;
  let cursor = 1;
  while (cursor < lines.length && lines[cursor].trim() === "") cursor += 1;

  const parsed: Record<string, string> = {};

  for (const field of requiredFields) {
    const line = lines[cursor];
    if (line === undefined) {
      issues.push({ file, field, message: "missing required field" });
      continue;
    }

    const match = line.match(new RegExp(`^${field}:\\s*(.*)$`));
    if (!match) {
      issues.push({ file, field, message: `expected ${field}: line` });
      continue;
    }

    parsed[field] = match[1].trim();
    cursor += 1;
  }

  while (lines[cursor]?.trim() === "") cursor += 1;

  const rebaselineLine = lines[cursor]?.match(/^rebaseline:\s*(.*)$/);
  if (rebaselineLine) {
    parsed.rebaseline = rebaselineLine[1].trim();
    cursor += 1;
  }
  if (lines[cursor]?.startsWith("rebaseline-reason:")) {
    const reasonLine = lines[cursor].match(/^rebaseline-reason:\s*(.*)$/);
    const reason = reasonLine?.[1].trim();
    if (!rebaselineLine || !reason || reason.length > 500) {
      issues.push({ file, field: "rebaseline-reason", message: "requires rebaseline: yes and a non-empty reason of at most 500 characters" });
    }
    cursor += 1;
  }

  const headSha = parsed["head-sha"];
  if (headSha !== undefined && !/^[0-9a-f]{40}$/.test(headSha)) {
    issues.push({ file, field: "head-sha", message: `expected full 40-character lowercase SHA, got ${JSON.stringify(headSha)}` });
  }

  const reviewRound = parsed["review-round"];
  if (reviewRound !== undefined && !isNonNegativeInteger(reviewRound)) {
    issues.push({ file, field: "review-round", message: `expected nonnegative integer, got ${JSON.stringify(reviewRound)}` });
  }

  const reviewedFiles = parsed["reviewed-files"];
  if (reviewedFiles !== undefined && !isNonNegativeInteger(reviewedFiles)) {
    issues.push({ file, field: "reviewed-files", message: `expected nonnegative integer, got ${JSON.stringify(reviewedFiles)}` });
  }

  const blockingSet = parsed["blocking-set"];
  if (blockingSet !== undefined) {
    if (verdict !== "needs-fix" && verdict !== "blocked") {
      if (blockingSet !== "") {
        issues.push({
          file,
          field: "blocking-set",
          message: `expected empty blocking-set for ${verdict} without fix-now findings, got ${JSON.stringify(blockingSet)}`,
        });
      }
    } else {
      const entries = blockingSet.split(",").map((entry) => entry.trim()).filter(Boolean);
      if (entries.length === 0 && verdict === "needs-fix") {
        issues.push({ file, field: "blocking-set", message: "expected at least one repo-relative path for needs-fix" });
      }
      for (const entry of entries) {
        if (!isRepoRelativePath(entry)) {
          issues.push({ file, field: "blocking-set", message: `invalid repo-relative path ${JSON.stringify(entry)}` });
        }
      }
    }
  }

  const rebaseline = parsed.rebaseline;
  if (rebaseline !== undefined) {
    if (rebaseline !== "yes") {
      issues.push({ file, field: "rebaseline", message: `expected yes when present, got ${JSON.stringify(rebaseline)}` });
    }
    if (reviewRound !== "0") {
      issues.push({ file, field: "rebaseline", message: `expected review-round 0 when present, got ${JSON.stringify(reviewRound ?? "missing")}` });
    }
  }

  if (cursor < lines.length) {
    const rest = lines.slice(cursor).join("\n").trim();
    if (!rest) {
      issues.push({ file, field: `verdict block ${index + 1}`, message: "missing content after required fields" });
    }
  }

  return issues;
}

function validateFindingTargetRules(blocks: string[], contractText: string, promptText: string): Issue[] {
  const issues: Issue[] = [];
  const contractFile = "skills/review-gate/references/verdict-contract.md";
  const promptFile = "skills/review-gate/PROMPT.md";
  const examplesFile = "skills/review-gate/references/verdict-examples.md";

  issues.push(...validateTextSnippets(contractFile, contractText, [
    {
      field: "finding targets",
      snippet: "A repository-relative target may name a file that does not exist at the reviewed head",
      message: "missing nonexistent-file blocking target rule",
    },
    {
      field: "finding targets",
      snippet: "for a missing directory, name at least one intended tracked file path inside it",
      message: "missing missing-directory creation target rule",
    },
    {
      field: "finding targets",
      snippet: "never a bare directory or trailing-slash path",
      message: "missing bare-directory blocking target prohibition",
    },
    {
      field: "finding targets",
      snippet: "Each finding row names its actionable target(s) in `<file/area>`",
      message: "missing finding target naming rule",
    },
    {
      field: "finding targets",
      snippet: "multiple distinct findings may share one target",
      message: "missing shared-target distinction rule",
    },
    {
      field: "finding targets",
      snippet: "A `fix-now` finding whose target is missing, ambiguous, a bare directory, or absent from `blocking-set` is not actionable",
      message: "missing non-actionable target rule",
    },
    {
      field: "finding targets",
      snippet: "non-`fix-now` findings cannot authorize edits",
      message: "missing non-fix-now authorization boundary",
    },
  ]));
  issues.push(...validateTextSnippets(promptFile, promptText, [
    {
      field: "finding targets",
      snippet: "Name each `fix-now` finding's target in its `<file/area>` exactly as it appears in `blocking-set`",
      message: "missing prompt finding target naming rule",
    },
    {
      field: "finding targets",
      snippet: "multiple distinct findings may share one target",
      message: "missing prompt shared-target rule",
    },
    {
      field: "finding targets",
      snippet: "for a missing directory, name the intended tracked file path inside it",
      message: "missing prompt missing-directory target rule",
    },
    {
      field: "finding targets",
      snippet: "never a bare directory or trailing-slash path",
      message: "missing prompt bare-directory prohibition",
    },
  ]));

  const needsFixBlocks = blocks.filter((block) => block.startsWith("## review-gate: needs-fix"));
  if (!needsFixBlocks.some((block) => block.includes("blocking-set: .impeccable/config.json") &&
    normalizeWhitespace(block).includes("- [high] [fix-now] .impeccable/config.json — create the missing .impeccable directory"))) {
    issues.push({ file: examplesFile, field: "finding targets", message: "missing missing-directory creation target example" });
  }
  for (const [index, block] of needsFixBlocks.entries()) {
    const headSha = block.match(/^head-sha: ([0-9a-f]{40})$/m)?.[1];
    const result = buildGateFindingLedger({
      body: block,
      permalink: "https://example.invalid/verdict",
      authorLogin: "reviewer",
      trustedReviewerLogins: ["reviewer"],
      prHeadSha: headSha ?? "",
    });
    if (result.kind !== "ok") {
      const detail = result.kind === "unresolved"
        ? result.issues.map((issue) => `${issue.code}: ${issue.detail}`).join("; ")
        : `${result.reason}: ${result.detail}`;
      issues.push({ file: examplesFile, field: "finding targets", message: `needs-fix example ${index + 1} fails ledger intake: ${detail}` });
    }
  }
  return issues;
}

function validateReadinessExamples(blocks: string[], contractText: string, promptText: string): Issue[] {
  const issues: Issue[] = [];
  const file = "skills/review-gate/references/verdict-examples.md";
  const mergeCandidateBlocks = blocks.filter((block) => block.startsWith("## review-gate: merge-candidate"));

  if (!mergeCandidateBlocks.some((block) => {
    const normalizedBlock = normalizeWhitespace(block);
    return normalizedBlock.includes("all applicable required checks are green on the current head") && normalizedBlock.includes("at least one applicable required check exercises the changed paths");
  })) {
    issues.push({
      file,
      field: "merge-candidate (configured required checks)",
      message: "missing configured required-check readiness path",
    });
  }

  if (!mergeCandidateBlocks.some((block) => {
    const normalizedBlock = normalizeWhitespace(block);
    return normalizedBlock.includes("no required checks are configured on the target branch") && normalizedBlock.includes("at least one green CI/check run on the current head exercises the changed paths");
  })) {
    issues.push({
      file,
      field: "merge-candidate (no required checks configured)",
      message: "missing no-required-check readiness path",
    });
  }

  if (!mergeCandidateBlocks.some((block) => normalizeWhitespace(block).includes("readiness evidence path: available"))) {
    issues.push({ file, field: "readiness evidence path", message: "missing available evidence-path example" });
  }

  if (!mergeCandidateBlocks.some((block) => normalizeWhitespace(block).includes("readiness evidence path: plan-unavailable"))) {
    issues.push({ file, field: "readiness evidence path", message: "missing plan-unavailable evidence-path example" });
  }

  const normalizedContract = normalizeWhitespace(contractText);
  if (!normalizedContract.includes("Record the readiness evidence path in the Review Record as `available`, `plan-unavailable`, or `indeterminate`.")) {
    issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "readiness evidence path", message: "missing indeterminate evidence-path rule" });
  }
  const docsOnlyAllowlistLines = contractText.split("\n").filter((line) => line.startsWith("- Docs-only allowlist:"));
  if (docsOnlyAllowlistLines.length !== 1) {
    issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: "expected exactly one canonical docs-only allowlist" });
  } else {
    const listText = docsOnlyAllowlistLines[0].slice("- Docs-only allowlist:".length).trim();
    const entries = listText.endsWith(".") ? listText.slice(0, -1).replace(/,\s+and\s+/, ", ").split(/,\s*/) : [];
    const paths: string[] = [];
    for (const entry of entries) {
      if (!/^`[^`]+`$/.test(entry)) {
        issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: `invalid canonical allowlist entry ${JSON.stringify(entry)}` });
        continue;
      }
      const path = entry.slice(1, -1);
      if (!isRepoRelativePath(path)) {
        issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: `invalid canonical allowlist path ${JSON.stringify(path)}` });
      }
      paths.push(path);
    }
    if (paths.length === 0) {
      issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: "canonical docs-only allowlist must contain at least one path" });
    }
    if (new Set(paths).size !== paths.length) {
      issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: "canonical docs-only allowlist must not contain duplicate paths" });
    }
  }
  const docsOnlyContractSnippets = [
    "`CONTEXT.md`, `WORKFLOW.md`, `AGENTS.md`, `.agents/repo-context.md` (delegated operational and safety policy), `skills/**`, `actions/**`, `prompts/**`, workflow and Review Gate contract files, and all other paths are not allowlisted.",
    "Any non-allowlisted path, including a mixed PR, uses the ordinary path-coverage rules below.",
    "The `pr-body` check must pass even when it is not a branch-required check.",
    "These paths remain allowlisted only while they contain portable adopter-neutral documentation.",
  ];
  for (const snippet of docsOnlyContractSnippets) {
    if (!normalizedContract.includes(normalizeWhitespace(snippet))) {
      issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "docs-only readiness", message: `missing canonical rule: ${snippet}` });
    }
  }
  const docsOnlyExample = mergeCandidateBlocks.some((block) => {
    const normalizedBlock = normalizeWhitespace(block);
    return normalizedBlock.includes("every changed path matches the canonical docs-only allowlist")
      && normalizedBlock.includes("`pr-body` check is successful at the current head")
      && normalizedBlock.includes("clean Review Gate content review is bound to the same head");
  });
  if (!docsOnlyExample) {
    issues.push({ file, field: "merge-candidate (docs-only allowlist)", message: "missing docs-only readiness example" });
  }
  if (!normalizeWhitespace(promptText).includes("docs-only readiness exception")) {
    issues.push({ file: "skills/review-gate/PROMPT.md", field: "docs-only readiness", message: "missing canonical docs-only readiness reference" });
  }

  if (!normalizedContract.includes("`getBranch protected: false` is sufficient evidence that no classic required checks exist")) {
    issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "classic protection", message: "missing protected:false readiness rule" });
  }
  if (!normalizedContract.includes("when the calling surface rejects it before reaching GitHub (including HTTP 400/unsupported endpoint), fall through to `rulesets`")) {
    issues.push({ file: "skills/review-gate/references/verdict-contract.md", field: "rulesets fallback", message: "missing rulesets fall-through rule" });
  }

  if (!blocks.some((block) => normalizeWhitespace(block).includes("only older-head results exist; no current-head evidence counts"))) {
    issues.push({
      file,
      field: "blocked (stale head)",
      message: "missing current-head versus older-head evidence note",
    });
  }

  return issues;
}

function main(): void {
  const contractText = readText(contractPath);
  const examplesText = readText(examplesPath);
  const promptText = readText(promptPath);

  const requiredFields = extractBulletFields(
    contractText,
    "Required fields immediately below the marker:",
    "Conditional marker immediately below the required fields:",
  );
  const conditionalFields = extractBulletFields(
    contractText,
    "Conditional marker immediately below the required fields:",
    "## Comment-only, no ref mutation",
  );

  const issues: Issue[] = [
    ...validateContractPrompt(requiredFields, conditionalFields, promptText),
    ...validateTextSnippets("skills/from-issue/references/pr-body-contract.md", readText(resolve(repoRoot, "skills/from-issue/references/pr-body-contract.md")), [
      {
        field: "test evidence",
        snippet: "current-head CI runner evidence is the expected source for test counts and node IDs when available",
        message: "missing expected current-head CI test evidence source",
      },
      {
        field: "test evidence",
        snippet: "Reject reports whose head, run attempt, or checked-out tree provenance does not match the latest current-head test check",
        message: "missing latest-attempt and tested-tree provenance requirement",
      },
      {
        field: "test evidence",
        snippet: "plus the current-head CI run link or exact local command and output",
        message: "missing general CI-link-or-local-command evidence rule",
      },
      {
        field: "test evidence",
        snippet: "In repositories that publish no runner report, or when the current-head CI report is unavailable, the exact local command and its runner output remain acceptable evidence",
        message: "missing local-command fallback for repositories without runner reports",
      },
      {
        field: "test evidence",
        snippet: "tested base (the checked-out merge commit's first parent)",
        message: "missing separate tested-base provenance rule",
      },
    ]),
    ...validateTextSnippets("skills/review-gate/references/verdict-contract.md", contractText, [
      {
        field: "readiness",
        snippet: "target branch's required status-check configuration",
        message: "missing canonical readiness configuration language",
      },
      {
        field: "readiness",
        snippet: "Configured path: all applicable required checks are green at the current head",
        message: "missing configured-path current-head readiness rule",
      },
      {
        field: "readiness",
        snippet: "No-required-check path: at least one green CI/check run on the current head",
        message: "missing no-required-check current-head readiness rule",
      },
      {
        field: "readiness",
        snippet: "Older-head results never count.",
        message: "missing older-head staleness rule",
      },
      {
        field: "readiness",
        snippet: "Branch protection is not required.",
        message: "missing branch-protection clarification",
      },
      {
        field: "readiness",
        snippet: "Merge remains HITL by default.",
        message: "missing explicit merge-authorization clarification",
      },
      {
        field: "test evidence",
        snippet: "runner-generated Bun JUnit artifact",
        message: "missing runner-generated report source",
      },
      {
        field: "test evidence",
        snippet: "latest applicable test check per app/name",
        message: "missing latest-check report selection rule",
      },
      {
        field: "test evidence",
        snippet: "Do not fall back to an older report when the latest attempt is missing, expired, or mismatched",
        message: "missing no-fallback report rule",
      },
      {
        field: "test evidence",
        snippet: "validate that report provenance matches the current head, run ID, attempt, base, tested commit, and tested tree",
        message: "missing report provenance validation requirement",
      },
      {
        field: "test evidence",
        snippet: "Current-head runner-generated test reports are the source for test node IDs when available",
        message: "missing current-head report node-ID source",
      },
      {
        field: "test evidence",
        snippet: "A report whose provenance does not match the latest check is not passing-node evidence",
        message: "missing invalid-report handling rule",
      },
    ]),
    ...validateTextSnippets("skills/review-gate/PROMPT.md", promptText, [
      {
        field: "readiness",
        snippet: "target branch's required status-check configuration",
        message: "missing canonical readiness configuration language",
      },
      {
        field: "readiness",
        snippet: "configured path: all applicable required checks are green at the current head",
        message: "missing configured-path current-head readiness rule",
      },
      {
        field: "readiness",
        snippet: "no-required-check path: at least one green CI/check run on the current head",
        message: "missing no-required-check current-head readiness rule",
      },
      {
        field: "readiness",
        snippet: "Older-head results never count.",
        message: "missing older-head staleness rule",
      },
      {
        field: "readiness",
        snippet: "Branch protection is not required.",
        message: "missing branch-protection clarification",
      },
      {
        field: "readiness",
        snippet: "Merge remains HITL by default.",
        message: "missing explicit merge-authorization clarification",
      },
      {
        field: "test evidence",
        snippet: "For tracer-workflow, current-head runner-generated test reports are the source for changed test node IDs when available",
        message: "missing current-head report node-ID source",
      },
      {
        field: "test evidence",
        snippet: "latest applicable test check per app/name",
        message: "missing latest-check report selection rule",
      },
      {
        field: "test evidence",
        snippet: "Do not fall back to a superseded, missing, expired, or mismatched report",
        message: "missing no-fallback report rule",
      },
    ]),
  ];

  issues.push(
    ...validateTextSnippets("skills/review-gate/references/verdict-contract.md", contractText, EVIDENCE_RULE_SNIPPETS),
    ...validateTextSnippets("skills/review-gate/PROMPT.md", promptText, EVIDENCE_RULE_SNIPPETS),
  );

  const blocks = parseCodeBlocks(examplesText);
  if (blocks.length === 0) {
    issues.push({
      file: "skills/review-gate/references/verdict-examples.md",
      field: "verdict block",
      message: "no ```verdict fenced code blocks found",
    });
  }

  blocks.forEach((block, index) => {
    issues.push(...validateVerdictBlock(block, index, requiredFields));
  });

  issues.push(...validateReadinessExamples(blocks, contractText, promptText));
  issues.push(...validateHandoffExamples(blocks, contractText, promptText));
  issues.push(...validateFindingTargetRules(blocks, contractText, promptText));

  const gptInstructions = currentGptInstructionsText();
  if (!gptInstructions) {
    issues.push({
      file: "actions/review-gate-gpt",
      field: "fixer handoff",
      message: "missing current GPT instructions package",
    });
  } else {
    issues.push(
      ...validateTextSnippets(gptInstructions.path, gptInstructions.text, [
        {
          field: "fixer handoff",
          snippet: "### Fixer handoff",
          message: "missing needs-fix fixer handoff requirement",
        },
        {
          field: "fixer handoff routing source",
          snippet: "adopter's authoritative runtime-routing source",
          message: "missing adopter-specific routing-source boundary",
        },
        {
          field: "fixer handoff routing unavailable",
          snippet: "`routing: unavailable`",
          message: "missing routing-unavailable fallback",
        },
      ]),
    );
    issues.push(...validateHandoffAssociation(gptInstructions.path, gptInstructions.text, GPT_HANDOFF_ASSOCIATION));
  }

  if (issues.length > 0) {
    report(issues);
    process.exitCode = 1;
    return;
  }

  console.log(`review-gate contract ok: ${blocks.length} verdict examples, prompt schema aligned`);
}

main();
