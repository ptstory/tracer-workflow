#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { formatCheckDiagnostic } from "./check-diagnostic";
import { buildGateFindingLedger } from "../tooling/lib/gate-finding-ledger";
import { parseGateFindingRow, parseGateReviewMetadata, targetNamedInLocation } from "../tooling/lib/verdict";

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

const FALSIFICATION_RULE_SNIPPETS = {
  contract: [
    "try to disprove",
    "against the surrounding code, tests, and repository state at the reviewed head",
    "Keep a finding unless specific evidence contradicts it",
    "failure to reproduce it is not enough to drop it",
    "retain it as uncertain in the existing finding prose",
    "name the evidence that would settle it",
    "Uncertainty is not a reason to silently discard a finding",
    "For each `fix-now` finding, state in its existing prose what was checked and the specific evidence supporting it",
    "at round `N > 0`, candidates must come from the prior blocking findings, the diff since the previously reviewed head, regressions introduced by that diff, or binding contract violations newly caused by that diff",
    "Full-tree access at round `N > 0` remains verification-only and cannot discover a new candidate",
  ].map((snippet) => ({ field: "finding falsification", snippet, message: `missing finding-falsification rule: ${snippet}` })),
  prompt: [
    "try to disprove each candidate finding",
    "against the surrounding code, tests, and repository state at the reviewed head",
    "Drop a candidate only when specific evidence contradicts it",
    "failure to reproduce it is not enough",
    "report it as uncertain in the existing finding prose",
    "naming the evidence that would settle it",
    "Uncertainty is not a reason to silently discard a finding",
    "For every `fix-now` finding, state in its existing finding prose what was checked and the specific evidence supporting it",
    "at round `N > 0`, candidates must derive from the labeled prior blocking set and labeled diff",
    "full-tree access remains verification-only",
  ].map((snippet) => ({ field: "finding falsification", snippet, message: `missing finding-falsification rule: ${snippet}` })),
};

const SEMANTIC_TEST_ADEQUACY_SNIPPETS = {
  contract: [
    "The Spec review assesses whether tests establish each binding observable behavioral outcome, separately from whether those tests executed successfully.",
    "whether tests establish each binding observable behavioral outcome",
    "including behavior stated in an explicitly binding Goal or Scope even when Acceptance criteria only says that the spec passes",
    "inspect the relevant test setup and actual assertions",
    "For each outcome, inspect the relevant test setup and actual assertions, then record a compact outcome-to-test/assertion mapping in the existing Spec review prose. Cite the assertion that demonstrates the outcome, or name the inadequate or missing coverage; do not add parser fields.",
    "Ask whether the assertion would fail if the required behavior were a no-op or incorrect.",
    "A test name, green run, count, mocked success, UI echo, or author claim is not proof",
    "an assertion observing the persisted listing or an equivalent independent result",
    "Do not require direct database assertions when a reliable end-to-end observation proves the result.",
    "within the existing prior-blocking-set and changed-diff scope",
    "Do not invent requirements from unmarked brief additions, or require tests for non-behavioral criteria properly verified by another evidence type.",
    "not a new verdict type.",
    "Runner output establishes that a test executed and passed; it does not establish that its assertions demonstrate the required behavior.",
  ].map((snippet) => ({ field: "semantic test adequacy", snippet, message: `missing semantic assertion-adequacy rule: ${snippet}` })),
  prompt: [
    "identify each observable behavioral outcome in the issue body",
    "including an explicitly binding Goal or Scope outcome when Acceptance criteria only says that the spec passes",
    "Inspect the relevant tests' actual setup and assertions",
    "state whether they would fail if that outcome were a no-op or incorrect",
    "Map each binding outcome to its supporting test and assertion",
    "test title, mocked success, UI echo, or author claim alone does not",
    "assertion observing persistence or an equivalent independent result",
    "Do not require direct database assertions when a reliable end-to-end observation proves the outcome",
    "Do not invent outcomes absent from binding scope",
    "Apply the same assertion-adequacy check to a claimed changed test within this scope",
    "Runner output proves that a test executed and passed, not that its assertions establish the required behavior.",
  ].map((snippet) => ({ field: "semantic test adequacy", snippet, message: `missing semantic assertion-adequacy rule: ${snippet}` })),
};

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

export const DIAGNOSIS_CATEGORIES = [
  "implementation-defect",
  "fundamental-semantic",
  "metadata-evidence",
  "reviewer-error",
  "missing-prerequisite",
  "inadequate-instructions",
  "ambiguous-requirement",
  "architectural",
  "human-decision",
] as const;

const COUNTED_CATEGORIES = new Set<string>(["implementation-defect", "fundamental-semantic"]);
const STOP_CATEGORIES = new Set<string>(["missing-prerequisite", "ambiguous-requirement", "architectural", "human-decision"]);
const EXAMPLE_ESCALATION_THRESHOLD = 2;
const STOP_MODEL_LINE = "- model: none (no escalation, owner decision)";

type CaseScenario = {
  heading: string;
  priorCountedHeads: number;
  categories: readonly string[];
  route: "default" | "escalation" | "stop";
  countedHeads: number;
};

// The seven illustrative handoff cases #326 requires in verdict-examples.md, with the
// scenario each must show. These are fixed here, not read from the handoff, so a case
// rewritten into a different but internally consistent scenario still fails.
const DIAGNOSIS_CASES: readonly CaseScenario[] = [
  { heading: "### Ordinary first failure", priorCountedHeads: 0, categories: ["implementation-defect"], route: "default", countedHeads: 1 },
  { heading: "### Second counted implementation-defect (escalation allowed)", priorCountedHeads: 1, categories: ["implementation-defect"], route: "escalation", countedHeads: 2 },
  { heading: "### Fundamental-semantic at round 0 against a clear criterion (escalation allowed)", priorCountedHeads: 0, categories: ["fundamental-semantic"], route: "escalation", countedHeads: 1 },
  { heading: "### Ordinary high-severity finding at round 0 (no escalation)", priorCountedHeads: 0, categories: ["implementation-defect"], route: "default", countedHeads: 1 },
  { heading: "### Prior human-decision heads do not count", priorCountedHeads: 0, categories: ["metadata-evidence"], route: "default", countedHeads: 0 },
  { heading: "### Mixed metadata-evidence and implementation-defect (the defect governs)", priorCountedHeads: 0, categories: ["implementation-defect", "metadata-evidence"], route: "default", countedHeads: 1 },
  { heading: "### Ambiguous requirement (stop, no model)", priorCountedHeads: 0, categories: ["ambiguous-requirement"], route: "stop", countedHeads: 0 },
];
const DIAGNOSIS_CASE_HEADINGS = DIAGNOSIS_CASES.map((scenario) => scenario.heading);

// Wording each of the contract, PROMPT.md and the current GPT instructions must carry.
const DIAGNOSIS_SOURCE_SNIPPETS: Array<{ field: string; snippet: string; message: string }> = [
  {
    field: "handoff diagnosis",
    snippet: "`diagnosis:`",
    message: "missing the required `diagnosis:` handoff entry",
  },
  {
    field: "handoff diagnosis",
    snippet: "one line per blocking finding",
    message: "missing the one-line-per-blocking-finding diagnosis rule",
  },
  {
    field: "handoff diagnosis",
    snippet: "`<blocking target> — <category> — <evidence link or quoted line>`",
    message: "missing the diagnosis line format",
  },
  {
    field: "handoff counted heads",
    snippet: "counts only if at least one blocking finding is `implementation-defect` or `fundamental-semantic`",
    message: "missing the rule that only implementation-defect or fundamental-semantic heads count",
  },
  {
    field: "handoff stop category",
    snippet: "stop category (`missing-prerequisite`, `ambiguous-requirement`, `architectural`, `human-decision`)",
    message: "missing the stop-category list",
  },
  {
    field: "handoff stop category",
    snippet: "`model: none (no escalation, owner decision)`",
    message: "missing the stop-category no-escalation model line",
  },
  {
    field: "handoff stop category",
    snippet: "`owner decision:`",
    message: "missing the stop-category owner decision line",
  },
  {
    field: "handoff diagnosis",
    snippet: "without a cited clear criterion it is `ambiguous-requirement`",
    message: "missing the rule that fundamental-semantic must cite a clear criterion",
  },
];

export type ContractSources = {
  contractText: string;
  promptText: string;
  gptPath: string;
  gptText: string;
  examplesText: string;
};

type HandoffDiagnosis = { target: string; category: string; evidence: string };

function parseDiagnosisLines(block: string): HandoffDiagnosis[] | null {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line.trim() === "- diagnosis:");
  if (start === -1) return null;
  const entries: HandoffDiagnosis[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  - ")) break;
    const parts = line.slice(4).split(" — ");
    entries.push({ target: parts[0]?.trim() ?? "", category: parts[1]?.trim() ?? "", evidence: parts.slice(2).join(" — ").trim() });
  }
  return entries;
}

// Counts blocking findings per target with the verdict parser itself, so every bullet
// style it accepts (`-` and `*`) is counted, and lists fix-now rows that name no
// blocking target.
function countFixNowFindings(block: string, targets: string[]): { counts: Map<string, number>; unmatched: string[]; complete: boolean } {
  const counts = new Map<string, number>();
  const metadata = parseGateReviewMetadata(block);
  for (const finding of metadata?.blockingFindings ?? []) {
    for (const target of finding.targets) counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  const unmatched: string[] = [];
  for (const line of block.split("\n")) {
    const row = parseGateFindingRow(line);
    if (row?.disposition !== "fix-now") continue;
    if (!targets.some((target) => targetNamedInLocation(row.location, target))) unmatched.push(row.location);
  }
  return { counts, unmatched, complete: metadata?.blockingFindingsComplete ?? false };
}

function blockField(block: string, name: string): string | undefined {
  return block.match(new RegExp(`^-?\\s*${name}:\\s*(.*)$`, "m"))?.[1]?.trim();
}

type HandoffRoute = "default" | "escalation" | "stop";

function routeOfModelLine(modelLine: string | undefined): HandoffRoute | null {
  if (modelLine === STOP_MODEL_LINE) return "stop";
  if (modelLine?.startsWith("- model: <escalation model from")) return "escalation";
  if (modelLine?.startsWith("- model: <default model from")) return "default";
  return null;
}

function validateHandoffDiagnosis(label: string, block: string, priorCountedHeads: number | null): Issue[] {
  const file = "skills/review-gate/references/verdict-examples.md";
  const issues: Issue[] = [];
  const push = (field: string, message: string) => issues.push({ file, field, message: `${label}: ${message}` });
  const diagnoses = parseDiagnosisLines(block);
  if (!diagnoses) {
    push("handoff diagnosis", "fixer handoff has no `diagnosis:` lines");
    return issues;
  }
  if (diagnoses.length === 0) push("handoff diagnosis", "`diagnosis:` has no lines");

  const targets = (blockField(block, "blocking-set") ?? "").split(",").map((target) => target.trim()).filter(Boolean);
  const { counts: findingRows, unmatched, complete } = countFixNowFindings(block, targets);
  // Full verdict examples are counted from the parser's findings, so a row the parser
  // cannot read must fail here rather than drop out of the count.
  if (priorCountedHeads === null && !complete) {
    push("handoff diagnosis", "the verdict parser reads this example's blocking findings as incomplete");
  }
  for (const target of targets) {
    const lines = diagnoses.filter((diagnosis) => diagnosis.target === target).length;
    if (lines === 0) push("handoff diagnosis", `no diagnosis line for blocking target ${target}`);
    // One line per blocking finding: a target with several fix-now rows needs as many lines.
    const rows = findingRows.get(target) ?? 0;
    if (lines > 0 && rows > 0 && lines !== rows) {
      push("handoff diagnosis", `blocking target ${target} has ${rows} fix-now findings but ${lines} diagnosis line${lines === 1 ? "" : "s"}`);
    }
  }
  for (const location of unmatched) {
    push("handoff diagnosis", `fix-now finding on ${location} is not in blocking-set`);
  }
  for (const diagnosis of diagnoses) {
    if (!targets.includes(diagnosis.target)) push("handoff diagnosis", `diagnosis target ${diagnosis.target} is not in blocking-set`);
    if (!(DIAGNOSIS_CATEGORIES as readonly string[]).includes(diagnosis.category)) {
      push("handoff diagnosis categories", `unknown diagnosis category ${diagnosis.category || "(none)"} for ${diagnosis.target}`);
    }
    if (!diagnosis.evidence) push("handoff diagnosis", `diagnosis for ${diagnosis.target} has no evidence`);
    if (diagnosis.category === "fundamental-semantic" && !diagnosis.evidence.startsWith("criterion:")) {
      push("handoff diagnosis", `fundamental-semantic diagnosis for ${diagnosis.target} must cite its clear criterion`);
    }
  }

  const categories = diagnoses.map((diagnosis) => diagnosis.category);
  const counted = categories.some((category) => COUNTED_CATEGORIES.has(category));
  const stopped = categories.some((category) => STOP_CATEGORIES.has(category));
  const unavailable = block.includes("- routing: unavailable");
  const modelLine = block.split("\n").find((line) => line.startsWith("- model:"));

  if (stopped) {
    if (modelLine !== STOP_MODEL_LINE) push("handoff stop category", `stop category present, so the model line must be \`${STOP_MODEL_LINE.slice(2)}\``);
    if (!/^- owner decision: \S/m.test(block)) push("handoff stop category", "stop category present without an `owner decision:` line");
  } else {
    if (modelLine === STOP_MODEL_LINE) push("handoff stop category", "names no model although no stop category is present");
    if (/^- owner decision:/m.test(block)) push("handoff stop category", "has an `owner decision:` line although no stop category is present");
    // The examples illustrate a routing source that escalates at the second counted
    // head, or at once for a fundamental-semantic finding with a cited criterion.
    const statedCount = Number(blockField(block, "substantive failed heads") ?? "0");
    const escalationAllowed = categories.includes("fundamental-semantic") || (counted && statedCount >= EXAMPLE_ESCALATION_THRESHOLD);
    if (!escalationAllowed && modelLine?.includes("escalation model")) {
      push("handoff escalation", "names an escalation model although the diagnoses and count do not allow escalation");
    }
  }
  if (!modelLine && !unavailable) push("handoff diagnosis", "fixer handoff has no model line");

  if (priorCountedHeads !== null) {
    // Each illustrative case has one correct route under the routing source the
    // examples assume, so the case must name exactly that placeholder.
    const countAfter = priorCountedHeads + (counted ? 1 : 0);
    const expectedRoute: HandoffRoute = stopped
      ? "stop"
      : categories.includes("fundamental-semantic") || (counted && countAfter >= EXAMPLE_ESCALATION_THRESHOLD)
        ? "escalation"
        : "default";
    const statedRoute = routeOfModelLine(modelLine);
    if (statedRoute !== expectedRoute) {
      push("handoff routing", `expected the ${expectedRoute} route, found ${statedRoute ?? "no recognised model line"}`);
    }
    const expected = countAfter;
    const stated = blockField(block, "substantive failed heads");
    if (stated !== String(expected)) push("handoff counted heads", `substantive failed heads should be ${expected} (prior ${priorCountedHeads}, this head ${counted ? "counts" : "does not count"}), found ${stated ?? "missing"}`);
  }
  return issues;
}

// A case's section runs from its heading to the next heading outside a fence, so a
// case whose fence was removed cannot borrow the next case's handoff.
function caseSectionLines(examplesText: string, heading: string): string[] | null {
  const lines = examplesText.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) return null;
  const section: string[] = [];
  let inFence = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("```")) inFence = !inFence;
    else if (!inFence && /^#{2,3} /.test(line)) break;
    section.push(line);
  }
  return section;
}

function parseHandoffCaseBlocks(examplesText: string): Map<string, string[]> {
  const cases = new Map<string, string[]>();
  for (const heading of DIAGNOSIS_CASE_HEADINGS) {
    const section = caseSectionLines(examplesText, heading);
    if (!section) continue;
    const blocks = section.join("\n").match(/^```handoff\n[\s\S]*?^```$/gm) ?? [];
    cases.set(heading, blocks.map((block) => block.replace(/^```handoff\n/, "").replace(/\n```$/, "")));
  }
  return cases;
}

const CONTRACT_CATEGORY_LIST_ANCHOR = "Each category comes from this";
const PROMPT_CATEGORY_LIST_ANCHOR = "Use only the contract's categories and their one-sentence tests:";
const GPT_CATEGORY_LIST_ANCHOR = "with a contract category:";

// The contract declares the categories as `- \`category\`: test` bullets after its anchor line.
function contractCategoryList(text: string): string[] | null {
  const lines = text.split("\n");
  const anchor = lines.findIndex((line) => line.includes(CONTRACT_CATEGORY_LIST_ANCHOR));
  if (anchor === -1) return null;
  const list: string[] = [];
  for (const line of lines.slice(anchor + 1)) {
    const category = line.match(/^- `([^`]+)`:/)?.[1];
    if (category) list.push(category);
    else if (list.length > 0 && line.trim() !== "" && !line.startsWith("  ")) break;
  }
  return list;
}

// PROMPT.md and the GPT instructions declare the categories inline, from the anchor to the first full stop.
function inlineCategoryList(text: string, anchor: string): string[] | null {
  const flat = text.replace(/\s+/g, " ");
  const start = flat.indexOf(anchor.replace(/\s+/g, " "));
  if (start === -1) return null;
  const rest = flat.slice(start + anchor.length);
  const declared = rest.slice(0, rest.indexOf("."));
  return [...declared.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

function validateCategoryList(file: string, list: string[] | null): Issue[] {
  const field = "handoff diagnosis categories";
  if (!list) return [{ file, field, message: "missing the declared diagnosis category list" }];
  const issues: Issue[] = [];
  for (const category of DIAGNOSIS_CATEGORIES) {
    if (!list.includes(category)) issues.push({ file, field, message: `declared category list is missing ${category}` });
  }
  for (const category of list) {
    if (!(DIAGNOSIS_CATEGORIES as readonly string[]).includes(category)) issues.push({ file, field, message: `declared category list has unknown category ${category}` });
  }
  if (issues.length === 0 && list.join(",") !== DIAGNOSIS_CATEGORIES.join(",")) {
    issues.push({ file, field, message: `declared category list is out of order: ${list.join(", ")}` });
  }
  return issues;
}

export function validateFindingFalsificationRules(contractText: string, promptText: string): Issue[] {
  return [
    ...validateTextSnippets("skills/review-gate/references/verdict-contract.md", contractText, FALSIFICATION_RULE_SNIPPETS.contract),
    ...validateTextSnippets("skills/review-gate/PROMPT.md", promptText, FALSIFICATION_RULE_SNIPPETS.prompt),
  ];
}

export function validateSemanticTestAdequacyRules(contractText: string, promptText: string): Issue[] {
  return [
    ...validateTextSnippets("skills/review-gate/references/verdict-contract.md", contractText, SEMANTIC_TEST_ADEQUACY_SNIPPETS.contract),
    ...validateTextSnippets("skills/review-gate/PROMPT.md", promptText, SEMANTIC_TEST_ADEQUACY_SNIPPETS.prompt),
  ];
}

export function validateDiagnosisRules(sources: ContractSources): Issue[] {
  const issues: Issue[] = [];
  for (const [file, text, list] of [
    ["skills/review-gate/references/verdict-contract.md", sources.contractText, contractCategoryList(sources.contractText)],
    ["skills/review-gate/PROMPT.md", sources.promptText, inlineCategoryList(sources.promptText, PROMPT_CATEGORY_LIST_ANCHOR)],
    [sources.gptPath, sources.gptText, inlineCategoryList(sources.gptText, GPT_CATEGORY_LIST_ANCHOR)],
  ] as const) {
    issues.push(...validateTextSnippets(file, text, DIAGNOSIS_SOURCE_SNIPPETS));
    issues.push(...validateCategoryList(file, list));
  }

  const examplesFile = "skills/review-gate/references/verdict-examples.md";
  const needsFixBlocks = parseCodeBlocks(sources.examplesText).filter((block) => block.startsWith("## review-gate: needs-fix"));
  for (const [index, block] of needsFixBlocks.entries()) {
    issues.push(...validateHandoffDiagnosis(`needs-fix example ${index + 1}`, block, null));
  }

  const cases = parseHandoffCaseBlocks(sources.examplesText);
  for (const heading of DIAGNOSIS_CASE_HEADINGS) {
    const blocks = cases.get(heading);
    if (!blocks) {
      issues.push({ file: examplesFile, field: "handoff diagnosis examples", message: `missing illustrative handoff case: ${heading.slice(4)}` });
      continue;
    }
    if (blocks.length !== 1) {
      issues.push({ file: examplesFile, field: "handoff diagnosis examples", message: `${heading.slice(4)}: expected one handoff fence in its own section, found ${blocks.length}` });
      continue;
    }
    const block = blocks[0];
    const prior = blockField(block, "prior counted heads");
    if (!prior || !isNonNegativeInteger(prior)) {
      issues.push({ file: examplesFile, field: "handoff counted heads", message: `${heading.slice(4)}: missing \`prior counted heads:\` context line` });
      continue;
    }
    issues.push(...validateHandoffDiagnosis(heading.slice(4), block, Number(prior)));
    const scenario = DIAGNOSIS_CASES.find((candidate) => candidate.heading === heading);
    if (scenario) issues.push(...validateCaseScenario(scenario, block, Number(prior)));
  }
  return issues;
}

// Checks a case against the scenario #326 requires for it, independent of the routing
// the handoff derives from its own diagnoses and count.
function validateCaseScenario(scenario: CaseScenario, block: string, prior: number): Issue[] {
  const file = "skills/review-gate/references/verdict-examples.md";
  const label = scenario.heading.slice(4);
  const issues: Issue[] = [];
  const push = (field: string, message: string) => issues.push({ file, field, message: `${label}: ${message}` });
  const categories = [...new Set((parseDiagnosisLines(block) ?? []).map((diagnosis) => diagnosis.category))].sort();
  const required = [...scenario.categories].sort();
  if (categories.join(",") !== required.join(",")) {
    push("handoff case scenario", `diagnosis categories must be ${required.join(", ")}, found ${categories.join(", ") || "none"}`);
  }
  if (prior !== scenario.priorCountedHeads) {
    push("handoff case scenario", `prior counted heads must be ${scenario.priorCountedHeads}, found ${prior}`);
  }
  const statedRoute = routeOfModelLine(block.split("\n").find((line) => line.startsWith("- model:")));
  if (statedRoute !== scenario.route) {
    push("handoff routing", `the case requires the ${scenario.route} route, found ${statedRoute ?? "no recognised model line"}`);
  }
  const stated = blockField(block, "substantive failed heads");
  if (stated !== String(scenario.countedHeads)) {
    push("handoff case scenario", `substantive failed heads must be ${scenario.countedHeads}, found ${stated ?? "missing"}`);
  }
  return issues;
}

const DIRECTORY_MARKER_SNIPPETS = [
  "never a bare directory path",
  "the trailing slash is the only directory marker",
  "a marked directory target is not actionable",
];

// Issue #334: a target is a directory only when it carries a trailing slash. The contract,
// PROMPT and examples must say so, and must no longer forbid every trailing-slash path.
export function validateDirectoryMarkerRules(sources: ContractSources): Issue[] {
  const issues: Issue[] = [];
  const snippets = DIRECTORY_MARKER_SNIPPETS.map((snippet) => ({ field: "directory marker", snippet, message: `missing directory marker rule: ${snippet}` }));
  for (const [file, text] of [
    ["skills/review-gate/references/verdict-contract.md", sources.contractText],
    ["skills/review-gate/PROMPT.md", sources.promptText],
  ] as const) {
    issues.push(...validateTextSnippets(file, text, snippets));
    if (normalizeWhitespace(text).includes("never a bare directory or trailing-slash path")) {
      issues.push({ file, field: "directory marker", message: "still forbids every trailing-slash path, which is now the directory marker" });
    }
  }
  const examplesFile = "skills/review-gate/references/verdict-examples.md";
  const section = sources.examplesText.slice(Math.max(0, sources.examplesText.indexOf("## Directory targets")));
  if (!sources.examplesText.includes("## Directory targets")) {
    issues.push({ file: examplesFile, field: "directory marker", message: "missing the Directory targets section" });
  }
  for (const snippet of ["blocking-set: docs.md/\n", "- [high] [fix-now] docs.md/ — ", "blocking-set: docs.md/index.md"]) {
    if (!section.includes(snippet)) issues.push({ file: examplesFile, field: "directory marker", message: `Directory targets section is missing ${JSON.stringify(snippet.trim())}` });
  }
  return issues;
}

export function readContractSources(): ContractSources {
  const gpt = currentGptInstructionsText();
  return {
    contractText: readText(contractPath),
    promptText: readText(promptPath),
    gptPath: gpt?.path ?? "actions/review-gate-gpt",
    gptText: gpt?.text ?? "",
    examplesText: readText(examplesPath),
  };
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

export function currentGptInstructionsText(): { path: string; text: string } | null {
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
      snippet: "never a bare directory path",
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
      snippet: "never a bare directory path",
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
    ...validateDirectoryMarkerRules(readContractSources()),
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
  issues.push(...validateDiagnosisRules(readContractSources()));
  issues.push(...validateFindingFalsificationRules(contractText, promptText));
  issues.push(...validateSemanticTestAdequacyRules(contractText, promptText));

  if (issues.length > 0) {
    report(issues);
    process.exitCode = 1;
    return;
  }

  console.log(`review-gate contract ok: ${blocks.length} verdict examples, prompt schema aligned`);
}

if (import.meta.main) main();
