import { describe, expect, test } from "bun:test";

import {
  currentGptInstructionsText,
  DIAGNOSIS_CATEGORIES,
  readContractSources,
  validateDiagnosisRules,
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

const CONTRACT = "skills/review-gate/references/verdict-contract.md";
const PROMPT = "skills/review-gate/PROMPT.md";
const EXAMPLES = "skills/review-gate/references/verdict-examples.md";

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

  test("fails when one of the seven illustrative cases is missing", () => {
    const base = sources();
    const examplesText = replaceAll(base.examplesText, "### Mixed metadata-evidence and implementation-defect (the defect governs)", "### Mixed findings");
    const issues = validateDiagnosisRules({ ...base, examplesText });
    expect(issues.some((issue) => issue.file === EXAMPLES && issue.field === "handoff diagnosis examples" && issue.message.includes("the defect governs"))).toBe(true);
  });
});
