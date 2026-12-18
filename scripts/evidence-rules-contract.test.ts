import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(repoRoot, path), "utf8").replace(/\s+/g, " ");

describe("PR-body contract evidence rules (#335)", () => {
  const contract = read("skills/from-issue/references/pr-body-contract.md");

  test("template carries the two conditional Evidence lines", () => {
    expect(contract).toContain("- Real response: <only when the change parses output from another service, tool, or export:");
    expect(contract).toContain("- New test files in CI: <each added, renamed, or copied test file and the current-head CI run whose runner output shows it executed, or 'none added'>");
  });

  test("states that a synthetic fixture is not a real response", () => {
    expect(contract).toContain("A synthetic or hand-written fixture is not a real response.");
  });

  test("states that a new test file must appear in the CI run", () => {
    expect(contract).toContain("A local run does not show that CI collects the file.");
  });
});
