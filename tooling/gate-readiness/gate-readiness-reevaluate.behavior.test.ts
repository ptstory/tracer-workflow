import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, test } from "bun:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = join(repoRoot, ".github/workflows/gate-readiness-reevaluate.yml");
const workflow = readFileSync(workflowPath, "utf8");
const headSha = "cccccccccccccccccccccccccccccccccccccccc";
const repository = "acme/repo";

type ResolveStep = { env: Record<string, string>; script: string };

// Reads the `resolve` step of the `resolve-ci-pr` job: its declared env entries and its run script.
function extractResolveStep(): ResolveStep {
  const lines = workflow.split("\n");
  const stepIndex = lines.findIndex((line) => line.trim() === "- id: resolve");
  if (stepIndex < 0) throw new Error("could not locate the resolve-ci-pr resolve step");
  const stepIndent = lines[stepIndex].indexOf("-");
  const stepLines: string[] = [];
  for (const line of lines.slice(stepIndex + 1)) {
    if (line.trim() && line.search(/\S/) <= stepIndent) break;
    stepLines.push(line);
  }

  const env: Record<string, string> = {};
  const envIndex = stepLines.findIndex((line) => line.trim() === "env:");
  if (envIndex >= 0) {
    const envIndent = stepLines[envIndex].search(/\S/);
    for (const line of stepLines.slice(envIndex + 1)) {
      if (!line.trim()) continue;
      if (line.search(/\S/) <= envIndent) break;
      const match = line.trim().match(/^([A-Z_][A-Z0-9_]*):\s*(.*)$/);
      if (!match) throw new Error(`unparsed env line: ${line}`);
      env[match[1]] = match[2];
    }
  }

  const runIndex = stepLines.findIndex((line) => line.trim() === "run: |");
  if (runIndex < 0) throw new Error("could not locate the resolve step script");
  const scriptIndent = stepLines[runIndex + 1].match(/^ */)?.[0].length ?? 0;
  const scriptLines: string[] = [];
  for (const line of stepLines.slice(runIndex + 1)) {
    if (line.trim() && !line.startsWith(" ".repeat(scriptIndent))) break;
    scriptLines.push(line.trim() ? line.slice(scriptIndent) : "");
  }
  return { env, script: scriptLines.join("\n") };
}

// Evaluates the step's declared env the way this workflow's runs showed it. `${{ github.event_path }}`
// arrived empty in every logged Gate Readiness Reevaluate run (for example run 50319127620).
function evaluateDeclaredEnv(declared: Record<string, string>): Record<string, string> {
  const known: Record<string, string> = {
    "${{ secrets.GITHUB_TOKEN }}": "fake-token",
    "${{ github.repository }}": repository,
    "${{ github.event_path }}": "",
  };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(declared)) {
    if (!(value in known)) throw new Error(`no test value for ${name}: ${value}`);
    env[name] = known[value];
  }
  return env;
}

type RunOptions = {
  event?: unknown;
  runnerEventPath?: "set" | "unset" | "missing-file";
  commitPulls?: unknown[];
};

type RunResult = { status: number; stdout: string; stderr: string; output: string; ghCalls: string[] };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runResolve(options: RunOptions): RunResult {
  const root = mkdtempSync(join(tmpdir(), "gate-readiness-reevaluate-"));
  roots.push(root);
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const eventPath = join(root, "event.json");
  const outputPath = join(root, "github_output");
  const ghLogPath = join(root, "gh.log");
  const pullsPath = join(root, "pulls.json");
  writeFileSync(outputPath, "");
  writeFileSync(ghLogPath, "");
  writeFileSync(pullsPath, JSON.stringify(options.commitPulls ?? []));
  if (options.runnerEventPath !== "missing-file") writeFileSync(eventPath, JSON.stringify(options.event ?? {}));

  // Fake gh: logs the call and applies the --jq filter to the fixture with jq.
  const ghPath = join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLogPath}"
filter="."
while [ $# -gt 0 ]; do
  if [ "$1" = "--jq" ]; then filter="$2"; shift 2; continue; fi
  shift
done
jq -r "$filter" "${pullsPath}"
`,
  );
  chmodSync(ghPath, 0o755);

  const step = extractResolveStep();
  const scriptPath = join(root, "resolve.sh");
  writeFileSync(scriptPath, step.script);

  const env: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    HOME: root,
    GITHUB_OUTPUT: outputPath,
    ...evaluateDeclaredEnv(step.env),
  };
  if (options.runnerEventPath !== "unset") env.GITHUB_EVENT_PATH = eventPath;

  const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", scriptPath], { env, encoding: "utf8" });
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(outputPath, "utf8"),
    ghCalls: readFileSync(ghLogPath, "utf8").split("\n").filter(Boolean),
  };
}

describe("gate-readiness reevaluation resolve-ci-pr step", () => {
  test("resolves the PR from workflow_run.pull_requests through the runner event file", () => {
    const result = runResolve({
      event: { workflow_run: { name: "CI", head_sha: headSha, pull_requests: [{ number: 341 }] } },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.output).toBe("pr-number=341\n");
    expect(result.ghCalls).toEqual([]);
  });

  test("falls back to the open PR for the head SHA when pull_requests is empty", () => {
    const result = runResolve({
      event: { workflow_run: { name: "CI", head_sha: headSha, pull_requests: [] } },
      commitPulls: [
        { number: 300, state: "closed" },
        { number: 412, state: "open" },
        { number: 405, state: "open" },
      ],
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.output).toBe("pr-number=405\n");
    expect(result.ghCalls).toHaveLength(1);
    expect(result.ghCalls[0]).toContain(`repos/${repository}/commits/${headSha}/pulls`);
  });

  test("writes an empty pr-number when no PR matches, so after-ci is skipped", () => {
    const result = runResolve({
      event: { workflow_run: { name: "CI", head_sha: headSha, pull_requests: [] } },
      commitPulls: [{ number: 300, state: "closed" }],
    });
    expect(result.status).toBe(0);
    expect(result.output).toBe("pr-number=\n");
  });

  test("fails with a message naming GITHUB_EVENT_PATH when the runner variable is unset", () => {
    const result = runResolve({ runnerEventPath: "unset", event: {} });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GITHUB_EVENT_PATH");
    expect(result.stderr).not.toContain("jq: error");
    expect(result.output).toBe("");
  });

  test("fails with a message naming GITHUB_EVENT_PATH when the event file is unreadable", () => {
    const result = runResolve({ runnerEventPath: "missing-file" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GITHUB_EVENT_PATH");
    expect(result.stderr).not.toContain("jq: error");
    expect(result.output).toBe("");
  });

  test("does not read the event path from the github.event_path expression", () => {
    expect(workflow).not.toMatch(/\$\{\{\s*github\.event_path\s*\}\}/);
  });
});
