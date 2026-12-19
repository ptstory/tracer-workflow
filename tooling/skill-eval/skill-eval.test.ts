import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "bun:test";

import { GRADER_PROMPT_TEMPLATE } from "./grader-prompt";
import {
  computeReadout,
  loadSkill,
  parseGraderVerdicts,
  parseOpenCodeEvents,
  runSkillEval,
  validateScenarioFile,
  type Arm,
  type ScenarioSpec,
  type ScenarioType,
} from "./skill-eval";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function miniScenario(id: string, type: ScenarioType, critical = true): ScenarioSpec {
  return {
    id,
    type,
    title: id,
    critical,
    prompt: "Fix the fixture.",
    fixture: { files: { "README.md": "fixture\n" } },
    criteria: [
      { id: "c1", text: "first" },
      { id: "c2", text: "second" },
    ],
  };
}

function runInput(
  model: string,
  scenarioId: string,
  scenarioType: ScenarioType,
  critical: boolean,
  arm: Arm,
  passes: [boolean, boolean],
): {
  model: string;
  scenarioId: string;
  scenarioType: ScenarioType;
  critical: boolean;
  arm: Arm;
  criteria: Array<{ id: string; pass: boolean }>;
} {
  return {
    model,
    scenarioId,
    scenarioType,
    critical,
    arm,
    criteria: [
      { id: "c1", pass: passes[0] },
      { id: "c2", pass: passes[1] },
    ],
  };
}

describe("OpenCode output parsing", () => {
  test("parses the sanitized real OpenCode JSONL response", () => {
    const sample = readFileSync(join(import.meta.dir, "fixtures", "opencode-run-response.sample.jsonl"), "utf8");
    const parsed = parseOpenCodeEvents(sample);
    expect(parsed.sessionId).toBe("sample");
    expect(parsed.assistantText).toBe("OK");
    expect(parsed.tokens).toEqual({ input: 5324, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    expect(parsed.steps).toBe(1);
    expect(parsed.cost).toBe(0);
    expect(parsed.timeline.map((entry) => entry.kind)).toEqual(["text", "step_finish"]);
  });

  test("captures ordered tool calls, skill calls, and cumulative tokens", () => {
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "fake-session", part: { sessionID: "fake-session" } }),
      JSON.stringify({
        type: "tool_use",
        part: { tool: "skill", state: { status: "completed", input: { id: "toy-skill" }, output: "<skill_content>" } },
      }),
      JSON.stringify({ type: "text", part: { text: "done" } }),
      JSON.stringify({
        type: "step_finish",
        part: { reason: "stop", cost: 0.25, tokens: { input: 10, output: 4, reasoning: 3, cache: { read: 2, write: 1 } } },
      }),
      JSON.stringify({
        type: "step_finish",
        part: { reason: "stop", cost: 0.5, tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
      }),
    ].join("\n");
    const parsed = parseOpenCodeEvents(stdout);
    expect(parsed.assistantText).toBe("done");
    expect(parsed.skillCalls).toEqual(["toy-skill"]);
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.tokens).toEqual({ input: 15, output: 5, reasoning: 3, cacheRead: 2, cacheWrite: 1 });
    expect(parsed.cost).toBe(0.75);
    expect(parsed.steps).toBe(2);
    expect(parsed.timeline.map((entry) => entry.kind)).toEqual(["tool", "text", "step_finish", "step_finish"]);
  });
});

describe("scenario and skill validation", () => {
  test("accepts the worked diagnosing-bugs scenario set", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "scenarios", "diagnosing-bugs.json"), "utf8"));
    const scenarioFile = validateScenarioFile(raw);
    expect(scenarioFile.scenarios.map((scenario) => scenario.type)).toEqual([
      "core-capability",
      "omission-checklist",
      "noisy-context",
    ]);
    expect(scenarioFile.models).toEqual(["openai/gpt-6-luna#max"]);
    expect(scenarioFile.scenarios.every((scenario) => scenario.critical)).toBe(true);
  });

  test("requires all three upstream scenario types", () => {
    expect(() =>
      validateScenarioFile({
        version: 1,
        name: "incomplete",
        scenarios: [
          {
            id: "only-core",
            type: "core-capability",
            prompt: "Fix it.",
            fixture: { files: { "README.md": "x\n" } },
            criteria: [{ id: "c1", text: "fixed" }],
          },
        ],
      }),
    ).toThrow("required scenario types: omission-checklist, noisy-context");
  });

  test("rejects fixture paths that escape the workspace", () => {
    expect(() =>
      validateScenarioFile({
        version: 1,
        name: "escape",
        scenarios: (["core-capability", "omission-checklist", "noisy-context"] as const).map((type) => ({
          id: type,
          type,
          prompt: "Fix it.",
          fixture: { files: { "../outside.txt": "x\n" } },
          criteria: [{ id: "c1", text: "fixed" }],
        })),
      }),
    ).toThrow("must be a relative path without '..'");
  });

  test("loads skill name and folded description from SKILL.md", () => {
    const root = tempDir("skill-eval-skill-");
    writeFileSync(
      join(root, "SKILL.md"),
      "---\nname: toy-skill\ndescription: >\n  First line\n  second line\n---\n\n# Toy skill\n",
    );
    const skill = loadSkill(root);
    expect(skill.name).toBe("toy-skill");
    expect(skill.description).toBe("First line second line");
  });
});

describe("grader verdict parsing", () => {
  const criteria = [
    { id: "first", text: "first criterion" },
    { id: "second", text: "second criterion" },
  ];

  test("parses fenced JSON and preserves criterion order", () => {
    const raw = 'Here is the result:\n```json\n{"criteria":[{"id":"second","pass":false,"reason":"missing"},{"id":"first","pass":true,"reason":"shown"}]}\n```';
    expect(parseGraderVerdicts(raw, criteria)).toEqual([
      { id: "first", pass: true, reason: "shown" },
      { id: "second", pass: false, reason: "missing" },
    ]);
  });

  test("rejects missing criteria and non-boolean passes", () => {
    expect(() => parseGraderVerdicts('{"criteria":[{"id":"first","pass":true,"reason":"ok"}]}', criteria)).toThrow(
      "missing criteria: second",
    );
    expect(() =>
      parseGraderVerdicts(
        '{"criteria":[{"id":"first","pass":"yes","reason":"ok"},{"id":"second","pass":true,"reason":"ok"}]}',
        criteria,
      ),
    ).toThrow("pass must be boolean");
  });
});

describe("release gate and readout", () => {
  const core = miniScenario("core", "core-capability");
  const checklist = miniScenario("checklist", "omission-checklist");
  const noisy = miniScenario("noisy", "noisy-context");
  const scenarios = [core, checklist, noisy];

  test("is not-ready when any criterion is 0% with the skill across all models", () => {
    const runs = scenarios.flatMap((scenario) => [
      runInput("model-a", scenario.id, scenario.type, scenario.critical, "without", [true, true]),
      runInput("model-a", scenario.id, scenario.type, scenario.critical, "with", [true, false]),
    ]);
    const readout = computeReadout(scenarios, ["model-a"], runs);
    expect(readout.universalFailures).toEqual(
      scenarios.map((scenario) => ({ scenarioId: scenario.id, criterionId: "c2", passed: 0, total: 1 })),
    );
    expect(readout.verdict).toBe("not-ready");
  });

  test("is not-ready on a critical scenario regression even when no criterion is universally failed", () => {
    const runs = scenarios.flatMap((scenario) => {
      if (scenario.id === core.id) {
        return [
          runInput("model-a", scenario.id, scenario.type, true, "without", [true, true]),
          runInput("model-a", scenario.id, scenario.type, true, "with", [true, false]),
          runInput("model-b", scenario.id, scenario.type, true, "without", [false, false]),
          runInput("model-b", scenario.id, scenario.type, true, "with", [true, true]),
        ];
      }
      return [
        runInput("model-a", scenario.id, scenario.type, true, "without", [false, false]),
        runInput("model-a", scenario.id, scenario.type, true, "with", [true, true]),
        runInput("model-b", scenario.id, scenario.type, true, "without", [false, false]),
        runInput("model-b", scenario.id, scenario.type, true, "with", [true, true]),
      ];
    });
    const readout = computeReadout(scenarios, ["model-a", "model-b"], runs);
    expect(readout.universalFailures).toEqual([]);
    expect(readout.regressions).toHaveLength(1);
    expect(readout.regressions[0]).toMatchObject({ model: "model-a", scenarioId: "core", critical: true, delta: -0.5 });
    expect(readout.verdict).toBe("not-ready");
  });

  test("is ready when no criterion is universally failed and no critical scenario regresses", () => {
    const runs = scenarios.flatMap((scenario) => [
      runInput("model-a", scenario.id, scenario.type, scenario.critical, "without", [false, false]),
      runInput("model-a", scenario.id, scenario.type, scenario.critical, "with", [true, true]),
    ]);
    const readout = computeReadout(scenarios, ["model-a"], runs);
    expect(readout.universalFailures).toEqual([]);
    expect(readout.regressions).toEqual([]);
    expect(readout.rows[0]).toMatchObject({ model: "model-a", withoutScore: 0, withScore: 1, delta: 1 });
    expect(readout.verdict).toBe("ready");
  });

  test("allows a non-critical negative delta while reporting it as a regression", () => {
    const soft = miniScenario("soft", "core-capability", false);
    const softScenarios = [soft, checklist, noisy];
    const runs = softScenarios.flatMap((scenario) => {
      if (scenario.id === soft.id) {
        return [
          runInput("model-a", scenario.id, scenario.type, scenario.critical, "without", [true, true]),
          runInput("model-a", scenario.id, scenario.type, scenario.critical, "with", [true, false]),
          runInput("model-b", scenario.id, scenario.type, scenario.critical, "without", [false, false]),
          runInput("model-b", scenario.id, scenario.type, scenario.critical, "with", [true, true]),
        ];
      }
      return [
        runInput("model-a", scenario.id, scenario.type, scenario.critical, "without", [false, false]),
        runInput("model-a", scenario.id, scenario.type, scenario.critical, "with", [true, true]),
        runInput("model-b", scenario.id, scenario.type, scenario.critical, "without", [false, false]),
        runInput("model-b", scenario.id, scenario.type, scenario.critical, "with", [true, true]),
      ];
    });
    const readout = computeReadout(softScenarios, ["model-a", "model-b"], runs);
    expect(readout.universalFailures).toEqual([]);
    expect(readout.regressions).toHaveLength(1);
    expect(readout.regressions[0]).toMatchObject({ model: "model-a", scenarioId: "soft", critical: false });
    expect(readout.verdict).toBe("ready");
  });
});

describe("end-to-end harness with a fake OpenCode runner", () => {
  function writeFakeOpencode(dir: string): string {
    const scriptPath = join(dir, "fake-opencode.js");
    const script = `#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = args[args.length - 1] ?? "";
const configPath = join(process.env.XDG_CONFIG_HOME ?? "", "opencode", "opencode.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const emit = (event) => console.log(JSON.stringify(event));
const sessionID = "fake-session";

function emitResult(text, tokens) {
  emit({ type: "step_start", sessionID, part: { sessionID, type: "step-start" } });
  if (text) emit({ type: "text", sessionID, part: { sessionID, type: "text", text } });
  emit({
    type: "step_finish",
    sessionID,
    part: { sessionID, type: "step-finish", reason: "stop", cost: 0, tokens },
  });
}

if (prompt.includes("You are an automated grader")) {
  const arm = prompt.match(/^Arm: (without|with)$/m)?.[1] ?? "without";
  const ids = [...prompt.matchAll(/^- \\[([^\\]]+)\\] /gm)].map((match) => match[1]);
  const mode = process.env.FAKE_OPENCODE_MODE ?? "normal";
  if (mode === "bad-grader") {
    emitResult("not json at all", { input: 7, output: 3, reasoning: 1, cache: { read: 0, write: 0 } });
  } else {
    const verdicts = ids.map((id) => ({
      id,
      pass: arm === "with" || id === "red-repro",
      reason: "fake grader evidence",
    }));
    emitResult(JSON.stringify({ criteria: verdicts }), { input: 7, output: 3, reasoning: 1, cache: { read: 0, write: 0 } });
  }
} else {
  const hasSkill = Array.isArray(config.skills) && config.skills.length > 0;
  if (hasSkill && !existsSync(join(config.skills[0], "toy-skill", "SKILL.md"))) {
    console.error("skill directory missing from isolated config");
    process.exit(2);
  }
  const leak = process.env.FAKE_OPENCODE_MODE === "leak-skill" || hasSkill;
  emit({ type: "step_start", sessionID, part: { sessionID, type: "step-start" } });
  if (leak) {
    emit({
      type: "tool_use",
      sessionID,
      part: {
        sessionID,
        tool: "skill",
        state: { status: "completed", input: { id: "toy-skill" }, output: "<skill_content>toy</skill_content>" },
      },
    });
  }
  emit({ type: "text", sessionID, part: { sessionID, type: "text", text: "Fake executor done." } });
  emit({
    type: "step_finish",
    sessionID,
    part: {
      sessionID,
      type: "step-finish",
      reason: "stop",
      cost: 0,
      tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 2, write: 1 } },
    },
  });
}
`;
    writeFileSync(scriptPath, script);
    chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  function writeToyEvaluation(root: string): { skillPath: string; scenarioPath: string } {
    const skillDir = join(root, "toy-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: toy-skill\ndescription: Toy skill for deterministic tests.\n---\n\n# Toy skill\n\nMarker.\n",
    );
    const scenarios = {
      version: 1,
      name: "toy-set",
      models: ["fake/model#max"],
      grader: { model: "fake/grader#max" },
      scenarios: [
        {
          id: "core",
          type: "core-capability",
          prompt: "Core scenario.",
          fixture: { files: { "README.md": "core\n" } },
          criteria: [
            { id: "red-repro", text: "reproduce before editing" },
            { id: "fix", text: "fix the bug" },
          ],
        },
        {
          id: "checklist",
          type: "omission-checklist",
          prompt: "Checklist scenario.",
          fixture: { files: { "README.md": "checklist\n" } },
          criteria: [{ id: "check-one", text: "complete the checklist" }],
        },
        {
          id: "noisy",
          type: "noisy-context",
          prompt: "Noisy scenario.",
          fixture: { files: { "README.md": "noisy\n" } },
          criteria: [{ id: "focused", text: "stay focused" }],
        },
      ],
    };
    const scenarioPath = join(root, "scenarios.json");
    writeFileSync(scenarioPath, JSON.stringify(scenarios, null, 2));
    return { skillPath: skillDir, scenarioPath };
  }

  test("grades with/without arms, links transcripts, records metrics, and repeats the verdict", async () => {
    const root = tempDir("skill-eval-e2e-");
    const fake = writeFakeOpencode(root);
    const { skillPath, scenarioPath } = writeToyEvaluation(root);
    const outOne = join(root, "out-one");
    const outTwo = join(root, "out-two");

    const first = await runSkillEval({ skillPath, scenarioPath, opencodePath: fake, outDir: outOne, timeoutMs: 10000 });
    const second = await runSkillEval({ skillPath, scenarioPath, opencodePath: fake, outDir: outTwo, timeoutMs: 10000 });

    expect(first.manifest.verdict).toBe("ready");
    expect(second.manifest.verdict).toBe(first.manifest.verdict);
    expect(first.manifest.grader).toMatchObject({
      model: "fake/grader#max",
      prompt: GRADER_PROMPT_TEMPLATE,
    });
    expect(first.manifest.grader.promptSha256).toHaveLength(64);
    expect(first.manifest.runs).toHaveLength(6);
    expect(first.manifest.readout.rows).toEqual([
      {
        model: "fake/model#max",
        withoutPassed: 1,
        withoutTotal: 4,
        withoutScore: 0.25,
        withPassed: 4,
        withTotal: 4,
        withScore: 1,
        delta: 0.75,
      },
    ]);
    expect(first.manifest.universalFailures).toEqual([]);
    expect(first.manifest.regressions).toEqual([]);
    expect(first.output).toContain("| model | without | with | delta |");
    expect(first.output).toContain("Grader model: fake/grader#max");
    expect(first.output).toContain("Universal failures (0% with skill on across all models)");
    expect(first.output).toContain("Regressions (negative per-scenario delta; critical ones block release)");
    expect(first.output).toContain("Release gate: ready");

    for (const run of first.manifest.runs) {
      expect(run.executor.tokens).toEqual({ input: 100, output: 10, reasoning: 5, cacheRead: 2, cacheWrite: 1 });
      expect(run.grader.tokens).toEqual({ input: 7, output: 3, reasoning: 1, cacheRead: 0, cacheWrite: 0 });
      expect(run.executor.wallMs).toBeGreaterThanOrEqual(0);
      expect(run.grader.wallMs).toBeGreaterThanOrEqual(0);
      expect(run.executor.skillActivated).toBe(run.arm === "with");
      expect(run.transcriptPath.startsWith(outOne)).toBe(true);
      expect(run.transcriptPath && existsSync(run.transcriptPath)).toBe(true);
      expect(run.transcriptUrl).toBe(pathToFileURL(run.transcriptPath).href);
      for (const criterion of run.criteria) {
        expect(criterion.graderModel).toBe("fake/grader#max");
        expect(criterion.transcriptUrl).toBe(run.transcriptUrl);
        expect(first.output).toContain(
          `model=fake/model#max scenario=${run.scenarioId} arm=${run.arm} criterion=${criterion.id} grader=fake/grader#max transcript=${run.transcriptUrl}`,
        );
      }
      const transcript = JSON.parse(readFileSync(run.transcriptPath, "utf8"));
      expect(transcript.grader.model).toBe("fake/grader#max");
      expect(transcript.grader.prompt).toContain(`Arm: ${run.arm}`);
      expect(transcript.grader.rawResponse).toContain('"criteria"');
      expect(transcript.criteriaVerdicts.every((verdict: { graderModel: string }) => verdict.graderModel === "fake/grader#max")).toBe(true);
    }
  });

  test("fails closed when a without-skill run invokes the skill tool", async () => {
    const root = tempDir("skill-eval-leak-");
    const fake = writeFakeOpencode(root);
    const { skillPath, scenarioPath } = writeToyEvaluation(root);
    const previous = process.env.FAKE_OPENCODE_MODE;
    process.env.FAKE_OPENCODE_MODE = "leak-skill";
    try {
      await expect(
        runSkillEval({ skillPath, scenarioPath, opencodePath: fake, outDir: join(root, "out"), timeoutMs: 10000 }),
      ).rejects.toThrow("skill isolation failure");
    } finally {
      if (previous === undefined) delete process.env.FAKE_OPENCODE_MODE;
      else process.env.FAKE_OPENCODE_MODE = previous;
    }
  });

  test("fails closed on invalid grader output and persists the failure transcript", async () => {
    const root = tempDir("skill-eval-bad-grader-");
    const fake = writeFakeOpencode(root);
    const { skillPath, scenarioPath } = writeToyEvaluation(root);
    const out = join(root, "out");
    const previous = process.env.FAKE_OPENCODE_MODE;
    process.env.FAKE_OPENCODE_MODE = "bad-grader";
    try {
      await expect(
        runSkillEval({ skillPath, scenarioPath, opencodePath: fake, outDir: out, timeoutMs: 10000 }),
      ).rejects.toThrow("grader returned an invalid verdict");
    } finally {
      if (previous === undefined) delete process.env.FAKE_OPENCODE_MODE;
      else process.env.FAKE_OPENCODE_MODE = previous;
    }
    const transcriptFile = join(out, "transcripts", "fake_model_max--core--without.transcript.json");
    expect(existsSync(transcriptFile)).toBe(true);
    const transcript = JSON.parse(readFileSync(transcriptFile, "utf8"));
    expect(transcript.grader.error).toContain("invalid grader JSON");
  });
});
