import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const skillRoot = dirname(fileURLToPath(import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(skillRoot, relativePath), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function section(text: string, heading: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start === -1) throw new Error(`missing ## ${heading}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) {
      end = index;
      break;
    }
  }
  return normalize(lines.slice(start + 1, end).join("\n"));
}

describe("from-issue branch and final-diff evidence contract (#3)", () => {
  const skill = read("SKILL.md");
  const dirty = section(skill, "Dirty checkout");
  const contract = section(skill, "Contract");
  const steps = section(skill, "Steps");
  const doNot = section(skill, "Do not");
  const prBody = normalize(read("references/pr-body-contract.md"));

  test("requires fetch/prune and actual default-branch resolution before edits", () => {
    for (const text of [dirty, contract, steps]) {
      expect(text).toContain("fetch and prune");
      expect(text).toContain("actual");
      expect(text).toContain("default branch");
    }
    expect(dirty).toContain("not a hard-coded `main`");
    expect(steps).toContain("before any implementation edit");
    expect(steps).toContain("remote metadata");
  });

  test("creates or resumes the issue branch before edits and never commits on the default branch", () => {
    expect(dirty).toContain("create or resume the dedicated issue branch from the current remote base");
    expect(dirty).toContain("never commit directly on the default branch");
    expect(steps).toContain("create or resume the issue branch from the current remote base before the first tracked edit");
    expect(steps).toContain("never commit directly on the default branch");
    expect(steps).toContain("commit explicit file paths only");
  });

  test("refuses dirty tracked changes unless explicitly allowed and preserves untracked directories", () => {
    expect(dirty).toContain("refuse to start with dirty tracked changes unless the run is explicitly allowed");
    expect(dirty).toContain("authorized issue-branch continuation");
    expect(dirty).toContain("no reset, stash, clean, or other destructive cleanup");
    expect(dirty).toContain("untracked tool, cache, or agent directories stay untracked");
    expect(dirty).toContain("stage explicit file paths only");
    expect(steps).toContain("refuse to start with dirty tracked changes");
    expect(steps).toContain("without reset, stash, clean, or destructive cleanup");
    expect(steps).toContain("must not be staged or included in commits or pr evidence");
  });

  test("regenerates PR body and evidence from the final diff after rebase or conflict resolution", () => {
    expect(contract).toContain("after any rebase, conflict resolution, amend, or other history rewrite, regenerate both from the settled final diff");
    expect(contract).toContain("changed-file list must match the actual final pr diff");
    expect(contract).toContain("never pre-rebase or pre-conflict state or a locally inferred list");
    expect(steps).toContain("if a rebase, conflict resolution, amend, or other history rewrite happens, regenerate the pr body and evidence bundle after the final diff is settled");
    expect(steps).toContain("changed-file list matches the final pr diff rather than pre-rebase or pre-conflict state");
    expect(prBody).toContain("changed files (final diff)");
    expect(prBody).toContain("derived from the actual final pr diff");
    expect(prBody).toContain("must match the final pr diff rather than a pre-rebase, pre-conflict, or locally inferred list");
    expect(prBody).toContain("must never include unrelated untracked tool, cache, or agent directories");
    expect(doNot).toContain("do not carry a pre-rebase or pre-conflict changed-file list into the pr body");
  });

  test("requires argument-based Git invocation and references the preflight helper", () => {
    for (const text of [dirty, contract, steps]) {
      expect(text).toContain("argument-based git invocation");
    }
    expect(dirty).toContain("no shell-composed command strings");
    expect(contract).toContain("shell-composed git commands");
    expect(steps).toContain("shell-composed git commands");
    expect(contract).toContain("tooling/from-issue-preflight/from-issue-preflight.ts");
    expect(steps).toContain("tooling/from-issue-preflight");
    expect(steps).toContain("preflight");
  });
});
