import { describe, expect, test } from "bun:test";

import {
  currentGptInstructionsText,
  DIAGNOSIS_CATEGORIES,
  readContractSources,
  validateDiagnosisRules,
  validateFindingFalsificationRules,
  validateSemanticTestAdequacyRules,
  type ContractSources,
} from "./check-review-gate-contract";

// Each fixture starts from the real sources in this repository and removes one rule,
// so a test fails exactly when the checker stops noticing that rule's absence.
function sources(): ContractSources {
  return readContractSources();
}

function dropLinesContaining(text: string, needle: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !line.includes(needle));
  if (kept.length === lines.length) throw new Error(`fixture setup: no line contains ${needle}`);
  return kept.join("\n");
}

// Matches across line wrapping, since the Markdown sources wrap sentences.
function replaceAll(text: string, from: string, to: string): string {
  const pattern = new RegExp(from.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
  if (!pattern.test(text)) throw new Error(`fixture setup: text does not contain ${from}`);
  return text.replace(pattern, to);
}

function fields(issues: Array<{ file: string; field: string; message: string }>, file: string): string[] {
  return issues.filter((issue) => issue.file === file).map((issue) => issue.field);
}

// Returns one illustrative case's section, from its heading to the end of its handoff fence.
function caseSection(examplesText: string, heading: string): string {
  const start = examplesText.indexOf(heading);
  if (start === -1) throw new Error(`fixture setup: no case ${heading}`);
  const end = examplesText.indexOf("\n```\n", examplesText.indexOf("```handoff", start)) + 5;
  return examplesText.slice(start, end);
}

function replaceFirst(text: string, from: string, to: string): string {
  const pattern = new RegExp(from.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"));
  if (!pattern.test(text)) throw new Error(`fixture setup: text does not contain ${from}`);
  return text.replace(pattern, to);
}

const CONTRACT = "skills/review-gate/references/verdict-contract.md";
const PROMPT = "skills/review-gate/PROMPT.md";
const EXAMPLES = "skills/review-gate/references/verdict-examples.md";

describe("finding falsification rules", () => {
  test("the repository's prompt and verdict contract require evidence-based falsification without expanding rounds", () => {
    const base = sources();
    expect(validateFindingFalsificationRules(base.contractText, base.promptText)).toEqual([]);
  });

  test("flags removal of the rule from PROMPT.md independently", () => {
    const base = sources();
    const brokenPrompt = base.promptText.replace(
      "Drop a candidate only when specific evidence contradicts it; failure to reproduce it is not enough.",
      "Drop a candidate when it cannot be reproduced.",
    );
    const issues = validateFindingFalsificationRules(base.contractText, brokenPrompt);
    expect(issues.filter((issue) => issue.file === PROMPT).map((issue) => issue.field)).toEqual([
      "finding falsification",
      "finding falsification",
    ]);
    expect(issues.some((issue) => issue.file === CONTRACT)).toBe(false);
  });

  test("flags removal of the rule from verdict-contract.md independently", () => {
    const base = sources();
    const brokenContract = base.contractText.replace(
      "Keep a finding unless specific evidence contradicts it;\nfailure to reproduce it is not enough to drop it.",
      "Drop a finding when it cannot be reproduced.",
    );
    const issues = validateFindingFalsificationRules(brokenContract, base.promptText);
    expect(issues.filter((issue) => issue.file === CONTRACT).map((issue) => issue.field)).toEqual([
      "finding falsification",
      "finding falsification",
    ]);
    expect(issues.some((issue) => issue.file === PROMPT)).toBe(false);
  });

  test("requires the prompt to name code, tests, and repository state as disproof evidence", () => {
    const base = sources();
    const brokenPrompt = replaceAll(
      base.promptText,
      "against the surrounding code, tests, and repository state at the reviewed head",
      "against the candidate itself",
    );
    expect(fields(validateFindingFalsificationRules(base.contractText, brokenPrompt), PROMPT)).toEqual([
      "finding falsification",
    ]);
  });

  test("requires the prompt to name evidence that would settle uncertainty", () => {
    const base = sources();
    const brokenPrompt = replaceAll(
      base.promptText,
      "naming the evidence that would settle it",
      "without identifying how to settle it",
    );
    expect(fields(validateFindingFalsificationRules(base.contractText, brokenPrompt), PROMPT)).toEqual([
      "finding falsification",
    ]);
  });

  test("requires the contract to name code, tests, and repository state as disproof evidence", () => {
    const base = sources();
    const brokenContract = replaceAll(
      base.contractText,
      "against the surrounding code, tests, and repository state at the reviewed head",
      "against the candidate itself",
    );
    expect(fields(validateFindingFalsificationRules(brokenContract, base.promptText), CONTRACT)).toEqual([
      "finding falsification",
    ]);
  });

  test("requires the contract to name evidence that would settle uncertainty", () => {
    const base = sources();
    const brokenContract = replaceAll(
      base.contractText,
      "name the evidence that would settle it",
      "omit how to settle it",
    );
    expect(fields(validateFindingFalsificationRules(brokenContract, base.promptText), CONTRACT)).toEqual([
      "finding falsification",
    ]);
  });
});

describe("semantic test assertion adequacy rules", () => {
  test("the repository's prompt and verdict contract require semantic outcome evidence", () => {
    const base = sources();
    expect(validateSemanticTestAdequacyRules(base.contractText, base.promptText)).toEqual([]);
  });

  test("flags removal of the no-op, assertion mapping, and persistence boundaries", () => {
    const base = sources();
    const brokenContract = base.contractText
      .replace("Ask whether the assertion would fail if the required behavior were a no-op or incorrect.", "Ask whether the test passed.")
      .replace("record a compact outcome-to-test/assertion mapping in the existing Spec review prose.", "record test counts in the Review Record.")
      .replace("an assertion observing the persisted listing or an equivalent independent result", "a passing UI assertion");
    const issues = validateSemanticTestAdequacyRules(brokenContract, base.promptText);
    expect(issues.filter((issue) => issue.file === CONTRACT).map((issue) => issue.field)).toEqual([
      "semantic test adequacy",
      "semantic test adequacy",
      "semantic test adequacy",
    ]);
  });

  test("flags negation of the required outcome-to-assertion mapping", () => {
    const base = sources();
    const negatedContract = base.contractText.replace(
      "then record a compact outcome-to-test/assertion mapping",
      "then do not record a compact outcome-to-test/assertion mapping",
    );
    const issues = validateSemanticTestAdequacyRules(negatedContract, base.promptText);
    expect(issues.filter((issue) => issue.file === CONTRACT).map((issue) => issue.field)).toEqual([
      "semantic test adequacy",
    ]);
  });

  test("flags removal of binding Goal or Scope and weak-acceptance coverage", () => {
    const base = sources();
    const brokenContract = base.contractText.replace(
      "including behavior stated in an explicitly binding Goal or Scope even when Acceptance criteria only says that the spec passes",
      "including behavior from the Acceptance criteria",
    );
    const issues = validateSemanticTestAdequacyRules(brokenContract, base.promptText);
    expect(issues.some((issue) => issue.file === CONTRACT && issue.field === "semantic test adequacy")).toBe(true);
  });

  test("flags removal of changed-test adequacy or the existing round boundary", () => {
    const base = sources();
    const brokenPrompt = replaceAll(
      replaceAll(
        base.promptText,
        "Apply the same assertion-adequacy check to a claimed changed test within this scope; do not reopen unrelated unchanged findings or reset review rounds.",
        "Review the changed test IDs and runner output.",
      ),
      "Runner output proves that a test executed and passed, not that its assertions establish the required behavior.",
      "Runner output proves the test passed.",
    );
    const issues = validateSemanticTestAdequacyRules(base.contractText, brokenPrompt);
    expect(issues.filter((issue) => issue.file === PROMPT).map((issue) => issue.field)).toEqual([
      "semantic test adequacy",
      "semantic test adequacy",
    ]);
  });

  test("rejects invented outcomes and blanket database assertions", () => {
    const base = sources();
    const brokenPrompt = replaceAll(
      replaceAll(base.promptText, "Do not invent outcomes absent from binding scope", "Invent outcomes absent from binding scope"),
      "Do not require direct database assertions when a reliable end-to-end observation proves the outcome.",
      "Always require direct database assertions.",
    );
    const issues = validateSemanticTestAdequacyRules(base.contractText, brokenPrompt);
    expect(issues.filter((issue) => issue.file === PROMPT && issue.field === "semantic test adequacy")).toHaveLength(2);
  });
});

describe("fixer handoff diagnosis rules", () => {
  test("the repository's contract, PROMPT, current GPT instructions and examples pass", () => {
    expect(validateDiagnosisRules(sources())).toEqual([]);
  });

  test("the current GPT instructions come from the latest package", () => {
    expect(currentGptInstructionsText()?.path).toBe("actions/review-gate-gpt/v1.5.0/custom-gpt-instructions.md");
  });

  test("lists exactly the nine categories from the issue", () => {
    expect([...DIAGNOSIS_CATEGORIES]).toEqual([
      "implementation-defect",
      "fundamental-semantic",
      "metadata-evidence",
      "reviewer-error",
      "missing-prerequisite",
      "inadequate-instructions",
      "ambiguous-requirement",
      "architectural",
      "human-decision",
    ]);
  });

  for (const [label, file, key] of [
    ["the contract", CONTRACT, "contractText"],
    ["PROMPT.md", PROMPT, "promptText"],
    ["the current GPT instructions", "gpt", "gptText"],
  ] as const) {
    test(`fails when ${label} drops the diagnosis requirement`, () => {
      const base = sources();
      const target = file === "gpt" ? base.gptPath : file;
      const issues = validateDiagnosisRules({ ...base, [key]: dropLinesContaining(base[key], "`diagnosis:`") });
      expect(fields(issues, target)).toContain("handoff diagnosis");
    });

    test(`fails when ${label} drops a category from the list`, () => {
      const base = sources();
      const target = file === "gpt" ? base.gptPath : file;
      const issues = validateDiagnosisRules({ ...base, [key]: replaceAll(base[key], "`architectural`", "`design`") });
      expect(fields(issues, target)).toContain("handoff diagnosis categories");
    });

    test(`fails when ${label} drops the stop-category rule`, () => {
      const base = sources();
      const target = file === "gpt" ? base.gptPath : file;
      const issues = validateDiagnosisRules({ ...base, [key]: replaceAll(base[key], "no escalation, owner decision", "escalate anyway") });
      expect(fields(issues, target)).toContain("handoff stop category");
    });

    test(`fails when ${label} drops the counted-head rule`, () => {
      const base = sources();
      const target = file === "gpt" ? base.gptPath : file;
      const issues = validateDiagnosisRules({ ...base, [key]: replaceAll(base[key], "counts only if at least one blocking finding is", "counts when any blocking finding is") });
      expect(fields(issues, target)).toContain("handoff counted heads");
    });
  }

  test("fails when an example needs-fix verdict drops its diagnosis", () => {
    const base = sources();
    const examplesText = dropLinesContaining(base.examplesText, 'src/auth.ts — implementation-defect — "missing auth guard on write path"');
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis" && issue.message.includes("src/auth.ts"))).toBe(true);
  });

  test("fails when an example uses a category outside the list", () => {
    const base = sources();
    const examplesText = replaceAll(base.examplesText, 'PR body — metadata-evidence — "missing required Docs explanation violates', 'PR body — paperwork — "missing required Docs explanation violates');
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(fields(issues, EXAMPLES)).toContain("handoff diagnosis categories");
  });

  test("fails when the ambiguous-requirement case names a model instead of stopping", () => {
    const base = sources();
    const examplesText = replaceAll(
      base.examplesText,
      "- model: none (no escalation, owner decision)",
      "- model: <escalation model from the reviewer's authoritative routing source>",
    );
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(fields(issues, EXAMPLES)).toContain("handoff stop category");
  });

  test("fails when a stop-category example drops its owner decision", () => {
    const base = sources();
    const examplesText = dropLinesContaining(base.examplesText, "- owner decision:");
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(fields(issues, EXAMPLES)).toContain("handoff stop category");
  });

  test("fails when a fundamental-semantic diagnosis cites no criterion", () => {
    const base = sources();
    const examplesText = replaceAll(base.examplesText, "fundamental-semantic — criterion:", "fundamental-semantic — evidence:");
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(fields(issues, EXAMPLES)).toContain("handoff diagnosis");
  });

  test("fails when the #292-shaped case counts its metadata-only head", () => {
    const base = sources();
    const marker = "### Prior human-decision heads do not count";
    const start = base.examplesText.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const end = base.examplesText.indexOf("\n```\n", base.examplesText.indexOf("```handoff", start)) + 5;
    const section = base.examplesText.slice(start, end);
    const broken = replaceAll(section, "- substantive failed heads: 0", "- substantive failed heads: 1");
    const issues = validateDiagnosisRules({ ...base, examplesText: base.examplesText.replace(section, broken) });
    expect(fields(issues, EXAMPLES)).toContain("handoff counted heads");
  });

  test("fails when an uncounted head names an escalation model", () => {
    const base = sources();
    const marker = "### Ordinary high-severity finding at round 0 (no escalation)";
    const start = base.examplesText.indexOf(marker);
    const end = base.examplesText.indexOf("\n```\n", base.examplesText.indexOf("```handoff", start)) + 5;
    const section = base.examplesText.slice(start, end);
    const broken = replaceAll(section, "<default model from", "<escalation model from");
    const issues = validateDiagnosisRules({ ...base, examplesText: base.examplesText.replace(section, broken) });
    expect(fields(issues, EXAMPLES)).toContain("handoff escalation");
  });

  test("fails when a target has two fix-now rows but one diagnosis line", () => {
    const base = sources();
    const examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n- [medium] [fix-now] src/auth.ts — write path skips the audit log.",
    );
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis" && issue.message.includes("src/auth.ts has 2 fix-now findings but 1 diagnosis line"))).toBe(true);
  });

  test("passes when a repeated fix-now target has one diagnosis line per finding", () => {
    const base = sources();
    let examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n- [medium] [fix-now] src/auth.ts — write path skips the audit log.",
    );
    const diagnosisLine = '  - src/auth.ts — implementation-defect — "missing auth guard on write path" (Standards)\n';
    const at = examplesText.indexOf(diagnosisLine);
    expect(at).toBeGreaterThan(-1);
    examplesText = examplesText.slice(0, at + diagnosisLine.length) + '  - src/auth.ts — implementation-defect — "write path skips the audit log" (Standards)\n' + examplesText.slice(at + diagnosisLine.length);
    expect(validateDiagnosisRules({ ...base, examplesText })).toEqual([]);
  });

  test("fails when a star-bullet second fix-now row on the same target has one diagnosis line", () => {
    const base = sources();
    const examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n* [medium] [fix-now] src/auth.ts — write path skips the audit log.",
    );
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis" && issue.message.includes("src/auth.ts has 2 fix-now findings but 1 diagnosis line"))).toBe(true);
  });

  test("passes when mixed - and * fix-now rows on one target each have a diagnosis line", () => {
    const base = sources();
    let examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n* [medium] [fix-now] src/auth.ts — write path skips the audit log.",
    );
    const diagnosisLine = '  - src/auth.ts — implementation-defect — "missing auth guard on write path" (Standards)\n';
    const at = examplesText.indexOf(diagnosisLine);
    expect(at).toBeGreaterThan(-1);
    examplesText = examplesText.slice(0, at + diagnosisLine.length) + '  - src/auth.ts — implementation-defect — "write path skips the audit log" (Standards)\n' + examplesText.slice(at + diagnosisLine.length);
    expect(validateDiagnosisRules({ ...base, examplesText })).toEqual([]);
  });

  test("fails when an example has a fix-now row the verdict parser cannot read", () => {
    const base = sources();
    const examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n-[medium] [fix-now] src/auth.ts — write path skips the audit log.",
    );
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis" && issue.message.includes("blocking findings as incomplete"))).toBe(true);
  });

  test("fails when a fix-now row's target has no diagnosis line and is not in blocking-set", () => {
    const base = sources();
    const examplesText = replaceFirst(
      base.examplesText,
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.",
      "- [high] [fix-now] src/auth.ts — missing auth guard on write path.\n- [high] [fix-now] src/session.ts — session is never closed.",
    );
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis" && issue.message.includes("src/session.ts"))).toBe(true);
  });

  test("fails when a case's handoff is deleted and the next case's fence would be borrowed", () => {
    const base = sources();
    const section = caseSection(base.examplesText, "### Ordinary first failure");
    const kept = section.slice(0, section.indexOf("```handoff"));
    const issues = validateDiagnosisRules({ ...base, examplesText: base.examplesText.replace(section, kept) });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis examples" && issue.message.includes("Ordinary first failure"))).toBe(true);
  });

  test("fails when the round-0 fundamental-semantic case routes to the default model", () => {
    const base = sources();
    const section = caseSection(base.examplesText, "### Fundamental-semantic at round 0 against a clear criterion (escalation allowed)");
    const broken = replaceAll(section, "<escalation model from", "<default model from");
    const issues = validateDiagnosisRules({ ...base, examplesText: base.examplesText.replace(section, broken) });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff routing" && issue.message.includes("Fundamental-semantic at round 0"))).toBe(true);
  });

  test("fails when the round-0 fundamental-semantic case is rewritten as a consistent default-routed defect", () => {
    const base = sources();
    const heading = "### Fundamental-semantic at round 0 against a clear criterion (escalation allowed)";
    const section = caseSection(base.examplesText, heading);
    let broken = replaceAll(section, "<escalation model from", "<default model from");
    broken = replaceAll(broken, "fundamental-semantic — criterion:", "implementation-defect —");
    broken = replaceAll(broken, "fundamental-semantic against a cited criterion; escalation allowed at round 0", "first counted head; default route");
    const mutated = { ...base, examplesText: base.examplesText.replace(section, broken) };
    // The rewritten handoff is internally consistent, so only the case's required scenario can catch it.
    expect(validateDiagnosisRules(mutated).some((issue) => issue.field === "handoff routing" && issue.message.startsWith("Fundamental-semantic at round 0") && issue.message.includes("the case requires the escalation route, found default"))).toBe(true);
    expect(validateDiagnosisRules(mutated).some((issue) => issue.file === EXAMPLES && issue.field === "handoff case scenario" && issue.message.includes("Fundamental-semantic at round 0") && issue.message.includes("fundamental-semantic"))).toBe(true);
  });

  test("fails when the second counted implementation-defect case routes to the default model", () => {
    const base = sources();
    const section = caseSection(base.examplesText, "### Second counted implementation-defect (escalation allowed)");
    const broken = replaceAll(section, "<escalation model from", "<default model from");
    const issues = validateDiagnosisRules({ ...base, examplesText: base.examplesText.replace(section, broken) });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff routing" && issue.message.includes("Second counted implementation-defect"))).toBe(true);
  });

  for (const [label, key, mutate] of [
    [
      "the contract",
      "contractText",
      (text: string) => replaceFirst(text, "- `architectural`: a correct fix needs a design or structural change beyond\n  this PR's scope.\n", ""),
    ],
    [
      "PROMPT.md",
      "promptText",
      (text: string) => replaceFirst(text, "`inadequate-instructions`, `ambiguous-requirement`, `architectural`,", "`inadequate-instructions`, `ambiguous-requirement`,"),
    ],
    [
      "the current GPT instructions",
      "gptText",
      (text: string) => replaceFirst(text, "`inadequate-instructions`, `ambiguous-requirement`, `architectural`,", "`inadequate-instructions`, `ambiguous-requirement`,"),
    ],
  ] as const) {
    test(`fails when ${label} drops architectural from its category list but keeps the stop rule`, () => {
      const base = sources();
      const mutated = mutate(base[key]);
      expect(mutated).toContain("`architectural`");
      const target = key === "contractText" ? CONTRACT : key === "promptText" ? PROMPT : base.gptPath;
      const issues = validateDiagnosisRules({ ...base, [key]: mutated });
      expect(issues.some((issue) => issue.file === target && issue.field === "handoff diagnosis categories" && issue.message.includes("architectural"))).toBe(true);
    });
  }

  test("fails when one of the seven illustrative cases is missing", () => {
    const base = sources();
    const examplesText = replaceAll(base.examplesText, "### Mixed metadata-evidence and implementation-defect (the defect governs)", "### Mixed findings");
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis examples" && issue.message.includes("the defect governs"))).toBe(true);
  });
});
