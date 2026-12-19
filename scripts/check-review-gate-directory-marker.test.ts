import { describe, expect, test } from "bun:test";

import { readContractSources, validateDirectoryMarkerRules, type ContractSources } from "./check-review-gate-contract";

const CONTRACT = "skills/review-gate/references/verdict-contract.md";
const PROMPT = "skills/review-gate/PROMPT.md";
const EXAMPLES = "skills/review-gate/references/verdict-examples.md";
const MARKER = "the trailing slash is the only directory marker";

function sources(): ContractSources {
  return readContractSources();
}

function drop(text: string, needle: string): string {
  const pattern = new RegExp(needle.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
  if (!pattern.test(text)) throw new Error(`fixture setup: text does not contain ${needle}`);
  return text.replace(pattern, "");
}

function files(issues: Array<{ file: string; field: string }>): string[] {
  return issues.filter((issue) => issue.field === "directory marker").map((issue) => issue.file);
}

describe("directory marker rules (#334)", () => {
  test("the repository's contract, PROMPT and examples state the marker", () => {
    expect(validateDirectoryMarkerRules(sources())).toEqual([]);
  });

  test("fails when the contract drops the marker rule", () => {
    const base = sources();
    expect(files(validateDirectoryMarkerRules({ ...base, contractText: drop(base.contractText, MARKER) }))).toContain(CONTRACT);
  });

  test("fails when PROMPT.md drops the marker rule", () => {
    const base = sources();
    expect(files(validateDirectoryMarkerRules({ ...base, promptText: drop(base.promptText, MARKER) }))).toContain(PROMPT);
  });

  test("fails when the examples drop the marked directory target", () => {
    const base = sources();
    expect(files(validateDirectoryMarkerRules({ ...base, examplesText: drop(base.examplesText, "blocking-set: docs.md/") }))).toContain(EXAMPLES);
  });

  test("fails when the contract still forbids every trailing-slash path", () => {
    const base = sources();
    const contractText = base.contractText.replace("never a bare directory path", "never a bare directory or trailing-slash path");
    expect(files(validateDirectoryMarkerRules({ ...base, contractText }))).toContain(CONTRACT);
  });
});
