#!/usr/bin/env bun

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";

import { GRADER_PROMPT_TEMPLATE, GRADER_PROMPT_VERSION } from "./grader-prompt";

export const SCENARIO_TYPES = ["core-capability", "omission-checklist", "noisy-context"] as const;

export type ScenarioType = (typeof SCENARIO_TYPES)[number];
export type Arm = "without" | "with";

export type CriterionSpec = {
  id: string;
  text: string;
};

export type FixtureSpec = {
  files?: Record<string, string>;
  repo?: string;
};

export type ScenarioSpec = {
  id: string;
  type: ScenarioType;
  title: string;
  critical: boolean;
  prompt: string;
  fixture: FixtureSpec;
  criteria: CriterionSpec[];
};

export type ScenarioFile = {
  version: 1;
  name: string;
  description?: string;
  models?: string[];
  grader?: { model?: string };
  scenarios: ScenarioSpec[];
};

export type TokenUsage = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type TimelineEntry =
  | { kind: "text"; text: string }
  | { kind: "tool"; tool: string; status: string; input: unknown; output: string }
  | { kind: "step_finish"; reason: string; tokens: TokenUsage; cost: number };

export type ParsedOpenCodeRun = {
  sessionId: string | null;
  events: Array<Record<string, unknown>>;
  assistantText: string;
  timeline: TimelineEntry[];
  toolCalls: Array<{ tool: string; status: string; input: unknown; output: string }>;
  skillCalls: string[];
  tokens: TokenUsage;
  cost: number;
  steps: number;
};

export type GraderCriterionVerdict = {
  id: string;
  pass: boolean;
  reason: string;
};

export type CriterionRecord = GraderCriterionVerdict & {
  graderModel: string;
  transcriptPath: string;
  transcriptUrl: string;
};

export type ArmRunRecord = {
  scenarioId: string;
  scenarioType: ScenarioType;
  scenarioTitle: string;
  critical: boolean;
  arm: Arm;
  model: string;
  criteria: CriterionRecord[];
  passed: number;
  total: number;
  score: number;
  executor: {
    model: string;
    sessionId: string | null;
    wallMs: number;
    tokens: TokenUsage;
    cost: number;
    steps: number;
    skillActivated: boolean;
    skillCalls: string[];
  };
  grader: {
    model: string;
    sessionId: string | null;
    wallMs: number;
    tokens: TokenUsage;
    cost: number;
    steps: number;
  };
  transcriptPath: string;
  transcriptUrl: string;
};

export type ReadoutRow = {
  model: string;
  withoutPassed: number;
  withoutTotal: number;
  withoutScore: number;
  withPassed: number;
  withTotal: number;
  withScore: number;
  delta: number;
};

export type ScenarioReadoutRow = {
  model: string;
  scenarioId: string;
  scenarioType: ScenarioType;
  critical: boolean;
  withoutPassed: number;
  withoutTotal: number;
  withoutScore: number;
  withPassed: number;
  withTotal: number;
  withScore: number;
  delta: number;
  negative: boolean;
};

export type UniversalFailure = {
  scenarioId: string;
  criterionId: string;
  passed: number;
  total: number;
};

export type Regression = {
  model: string;
  scenarioId: string;
  critical: boolean;
  withoutScore: number;
  withScore: number;
  delta: number;
};

export type Readout = {
  rows: ReadoutRow[];
  perScenario: ScenarioReadoutRow[];
  universalFailures: UniversalFailure[];
  regressions: Regression[];
  verdict: "ready" | "not-ready";
};

export type EvalManifest = {
  schemaVersion: 1;
  name: string;
  description?: string;
  startedAt: string;
  finishedAt: string;
  wallMs: number;
  skill: { name: string; sourcePath: string; sha256: string };
  scenarioFile: { name: string; path: string };
  scenarios: ScenarioSpec[];
  models: string[];
  grader: {
    model: string;
    promptVersion: string;
    promptSha256: string;
    prompt: string;
  };
  runs: ArmRunRecord[];
  readout: Readout;
  universalFailures: UniversalFailure[];
  regressions: Regression[];
  verdict: "ready" | "not-ready";
};

export type EvalOptions = {
  skillPath: string;
  scenarioPath: string;
  models?: string[];
  graderModel?: string;
  outDir?: string;
  timeoutMs?: number;
  opencodePath?: string;
};

export type EvalResult = {
  outDir: string;
  manifestPath: string;
  manifest: EvalManifest;
  output: string;
};

export type LoadedSkill = {
  name: string;
  description: string;
  rootDir: string;
  skillFile: string;
  content: string;
};

export type WorkspaceSnapshot = {
  gitStatus: string;
  gitDiff: string;
  files: Record<string, string>;
};

type SpawnResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  wallMs: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function validateRelativePath(value: string, label: string): string {
  const normalized = value.replaceAll("\\", "/");
  if (!normalized || isAbsolute(normalized) || win32.isAbsolute(normalized) || normalized.split("/").includes("..")) {
    throw new Error(`${label} must be a relative path without '..': ${value}`);
  }
  return normalized;
}

function normalizeScenario(raw: unknown, index: number): ScenarioSpec {
  const where = `scenarios[${index}]`;
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  const id = requireNonEmptyString(raw.id, `${where}.id`);
  const type = requireNonEmptyString(raw.type, `${where}.type`);
  if (!SCENARIO_TYPES.includes(type as ScenarioType)) {
    throw new Error(`${where}.type must be one of ${SCENARIO_TYPES.join(", ")}; got ${type}`);
  }
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : id;
  const critical = raw.critical === undefined ? true : raw.critical;
  if (typeof critical !== "boolean") throw new Error(`${where}.critical must be a boolean`);
  const prompt = requireNonEmptyString(raw.prompt, `${where}.prompt`);

  if (!isRecord(raw.fixture)) throw new Error(`${where}.fixture must be an object`);
  const fixture = raw.fixture;
  const hasFiles = fixture.files !== undefined;
  const hasRepo = fixture.repo !== undefined;
  if (hasFiles === hasRepo) throw new Error(`${where}.fixture must define exactly one of files or repo`);
  let normalizedFixture: FixtureSpec;
  if (hasFiles) {
    if (!isRecord(fixture.files)) throw new Error(`${where}.fixture.files must be an object`);
    const files: Record<string, string> = {};
    for (const [path, content] of Object.entries(fixture.files)) {
      if (typeof content !== "string") throw new Error(`${where}.fixture.files[${path}] must be a string`);
      files[validateRelativePath(path, `${where}.fixture.files path`)] = content;
    }
    if (Object.keys(files).length === 0) throw new Error(`${where}.fixture.files must not be empty`);
    normalizedFixture = { files };
  } else {
    const repo = requireNonEmptyString(fixture.repo, `${where}.fixture.repo`);
    normalizedFixture = { repo: validateRelativePath(repo, `${where}.fixture.repo`) };
  }

  if (!Array.isArray(raw.criteria) || raw.criteria.length === 0) {
    throw new Error(`${where}.criteria must be a non-empty array`);
  }
  const criteria: CriterionSpec[] = [];
  const criterionIds = new Set<string>();
  raw.criteria.forEach((entry, criterionIndex) => {
    if (!isRecord(entry)) throw new Error(`${where}.criteria[${criterionIndex}] must be an object`);
    const criterionId = requireNonEmptyString(entry.id, `${where}.criteria[${criterionIndex}].id`);
    if (criterionIds.has(criterionId)) throw new Error(`${where} has duplicate criterion id ${criterionId}`);
    criterionIds.add(criterionId);
    criteria.push({
      id: criterionId,
      text: requireNonEmptyString(entry.text, `${where}.criteria[${criterionIndex}].text`),
    });
  });

  return { id, type: type as ScenarioType, title, critical, prompt, fixture: normalizedFixture, criteria };
}

export function validateScenarioFile(data: unknown, source = "scenario file"): ScenarioFile {
  if (!isRecord(data)) throw new Error(`${source} must contain a JSON object`);
  if (data.version !== 1) throw new Error(`${source} version must be 1`);
  const name = requireNonEmptyString(data.name, `${source} name`);
  const description = typeof data.description === "string" && data.description.trim() ? data.description.trim() : undefined;
  if (!Array.isArray(data.scenarios) || data.scenarios.length === 0) {
    throw new Error(`${source} scenarios must be a non-empty array`);
  }
  const scenarios = data.scenarios.map((scenario, index) => normalizeScenario(scenario, index));
  const ids = new Set<string>();
  const scenarioArtifactParts = new Set<string>();
  for (const scenario of scenarios) {
    if (ids.has(scenario.id)) throw new Error(`${source} has duplicate scenario id ${scenario.id}`);
    ids.add(scenario.id);
    const artifactPart = safeFilePart(scenario.id);
    if (scenarioArtifactParts.has(artifactPart)) {
      throw new Error(`${source} has scenario IDs that collide after artifact path normalization: ${scenario.id}`);
    }
    scenarioArtifactParts.add(artifactPart);
  }
  const presentTypes = new Set(scenarios.map((scenario) => scenario.type));
  const missingTypes = SCENARIO_TYPES.filter((type) => !presentTypes.has(type));
  if (missingTypes.length > 0) {
    throw new Error(`${source} must include required scenario types: ${missingTypes.join(", ")}`);
  }

  let models: string[] | undefined;
  if (data.models !== undefined) {
    if (!Array.isArray(data.models) || data.models.length === 0) {
      throw new Error(`${source} models must be a non-empty array when present`);
    }
    models = data.models.map((model, index) => requireNonEmptyString(model, `${source} models[${index}]`));
  }

  let grader: { model?: string } | undefined;
  if (data.grader !== undefined) {
    if (!isRecord(data.grader)) throw new Error(`${source} grader must be an object when present`);
    grader = data.grader.model === undefined ? {} : { model: requireNonEmptyString(data.grader.model, `${source} grader.model`) };
  }

  return { version: 1, name, ...(description ? { description } : {}), ...(models ? { models } : {}), ...(grader ? { grader } : {}), scenarios };
}

function parseFrontmatterField(frontmatter: string, field: string): string | null {
  const lines = frontmatter.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.startsWith(`${field}:`)) continue;
    const rest = line.slice(field.length + 1).trim();
    if (rest === ">" || rest === "|") {
      const parts: string[] = [];
      for (let inner = index + 1; inner < lines.length; inner += 1) {
        const next = lines[inner];
        if (next.trim() === "") continue;
        if (!/^\s+/.test(next)) break;
        parts.push(next.trim());
      }
      return parts.join(" ").trim() || null;
    }
    const unquoted = rest.replace(/^(['"])(.*)\1$/, "$2").trim();
    return unquoted || null;
  }
  return null;
}

export function loadSkill(skillPath: string): LoadedSkill {
  const absolute = resolve(skillPath);
  if (!existsSync(absolute)) throw new Error(`skill path does not exist: ${skillPath}`);
  const stats = statSync(absolute);
  let rootDir: string;
  let skillFile: string;
  if (stats.isDirectory()) {
    rootDir = absolute;
    skillFile = join(rootDir, "SKILL.md");
  } else if (stats.isFile() && basename(absolute) === "SKILL.md") {
    skillFile = absolute;
    rootDir = dirname(absolute);
  } else {
    throw new Error(`skill path must be a directory or a SKILL.md file: ${skillPath}`);
  }
  if (!existsSync(skillFile)) throw new Error(`skill path has no SKILL.md: ${skillPath}`);
  const content = readFileSync(skillFile, "utf8");
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error(`skill SKILL.md has no YAML frontmatter: ${skillFile}`);
  const name = parseFrontmatterField(match[1], "name");
  const description = parseFrontmatterField(match[1], "description");
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`skill frontmatter name is missing or invalid in ${skillFile}`);
  }
  if (!description) throw new Error(`skill frontmatter description is missing in ${skillFile}`);
  return { name, description, rootDir, skillFile, content };
}

function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseOpenCodeEvents(stdout: string): ParsedOpenCodeRun {
  const events: Array<Record<string, unknown>> = [];
  const timeline: TimelineEntry[] = [];
  const textParts: string[] = [];
  const toolCalls: Array<{ tool: string; status: string; input: unknown; output: string }> = [];
  const skillCalls: string[] = [];
  const tokens = emptyTokens();
  let sessionId: string | null = null;
  let cost = 0;
  let steps = 0;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
    events.push(parsed);
    if (typeof parsed.sessionID === "string" && parsed.sessionID) sessionId = parsed.sessionID;
    const part = isRecord(parsed.part) ? parsed.part : null;
    if (!part) continue;
    if (!sessionId && typeof part.sessionID === "string" && part.sessionID) sessionId = part.sessionID;

    if (parsed.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
      timeline.push({ kind: "text", text: part.text });
      continue;
    }

    if (parsed.type === "tool_use" && typeof part.tool === "string") {
      const state = isRecord(part.state) ? part.state : {};
      const input = state.input;
      const rawOutput = state.output;
      const output = typeof rawOutput === "string" ? rawOutput : rawOutput === undefined ? "" : JSON.stringify(rawOutput);
      const status = typeof state.status === "string" ? state.status : "unknown";
      toolCalls.push({ tool: part.tool, status, input, output });
      timeline.push({ kind: "tool", tool: part.tool, status, input, output });
      if (part.tool === "skill" && isRecord(input)) {
        const skillId = typeof input.id === "string" ? input.id : typeof input.name === "string" ? input.name : null;
        if (skillId) skillCalls.push(skillId);
      }
      continue;
    }

    if (parsed.type === "step_finish") {
      const rawTokens = isRecord(part.tokens) ? part.tokens : {};
      const cache = isRecord(rawTokens.cache) ? rawTokens.cache : {};
      const stepTokens: TokenUsage = {
        input: finiteNumber(rawTokens.input),
        output: finiteNumber(rawTokens.output),
        reasoning: finiteNumber(rawTokens.reasoning),
        cacheRead: finiteNumber(cache.read),
        cacheWrite: finiteNumber(cache.write),
      };
      tokens.input += stepTokens.input;
      tokens.output += stepTokens.output;
      tokens.reasoning += stepTokens.reasoning;
      tokens.cacheRead += stepTokens.cacheRead;
      tokens.cacheWrite += stepTokens.cacheWrite;
      const stepCost = finiteNumber(part.cost);
      cost += stepCost;
      steps += 1;
      timeline.push({
        kind: "step_finish",
        reason: typeof part.reason === "string" ? part.reason : "unknown",
        tokens: stepTokens,
        cost: stepCost,
      });
    }
  }

  return {
    sessionId,
    events,
    assistantText: textParts.join("\n"),
    timeline,
    toolCalls,
    skillCalls,
    tokens,
    cost,
    steps,
  };
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    const candidate = fenced[1].trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) return candidate;
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  throw new Error("grader response did not contain a JSON object");
}

export function parseGraderVerdicts(raw: string, criteria: CriterionSpec[]): GraderCriterionVerdict[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (error) {
    throw new Error(`invalid grader JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.criteria)) {
    throw new Error("grader JSON must contain a criteria array");
  }
  const byId = new Map<string, GraderCriterionVerdict>();
  for (const [index, entry] of parsed.criteria.entries()) {
    if (!isRecord(entry)) throw new Error(`grader criteria[${index}] must be an object`);
    const id = requireNonEmptyString(entry.id, `grader criteria[${index}].id`);
    if (byId.has(id)) throw new Error(`grader returned duplicate criterion id ${id}`);
    if (typeof entry.pass !== "boolean") throw new Error(`grader criterion ${id} pass must be boolean`);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") throw new Error(`grader criterion ${id} reason must be a non-empty string`);
    byId.set(id, { id, pass: entry.pass, reason: entry.reason.trim() });
  }
  const expectedIds = criteria.map((criterion) => criterion.id);
  const missing = expectedIds.filter((id) => !byId.has(id));
  const extra = [...byId.keys()].filter((id) => !expectedIds.includes(id));
  if (missing.length > 0) throw new Error(`grader is missing criteria: ${missing.join(", ")}`);
  if (extra.length > 0) throw new Error(`grader returned unknown criteria: ${extra.join(", ")}`);
  return expectedIds.map((id) => byId.get(id)!);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function buildGraderPrompt(
  template: string,
  input: {
    scenario: ScenarioSpec;
    arm: Arm;
    model: string;
    transcript: ParsedOpenCodeRun;
    snapshot: WorkspaceSnapshot;
  },
): string {
  const { scenario, arm, model, transcript, snapshot } = input;
  const criteriaText = scenario.criteria.map((criterion) => `- [${criterion.id}] ${criterion.text}`).join("\n");
  const timelineText = transcript.timeline
    .map((entry, index) => {
      if (entry.kind === "text") return `${index + 1}. [text] ${truncate(entry.text, 4000)}`;
      if (entry.kind === "tool") {
        return `${index + 1}. [tool:${entry.tool}] status=${entry.status} input=${JSON.stringify(entry.input)} output=${truncate(entry.output, 6000)}`;
      }
      return `${index + 1}. [step_finish] reason=${entry.reason} tokens=${JSON.stringify(entry.tokens)} cost=${entry.cost}`;
    })
    .join("\n");
  const workspaceText = [
    `git status:\n${snapshot.gitStatus || "(clean)"}`,
    `git diff:\n${truncate(snapshot.gitDiff || "(none)", 20000)}`,
    `files:\n${Object.entries(snapshot.files)
      .map(([path, content]) => `--- ${path} ---\n${truncate(content, 12000)}`)
      .join("\n\n")}`,
  ].join("\n\n");
  const replacements: Record<string, string> = {
    arm,
    scenario_id: scenario.id,
    scenario_type: scenario.type,
    scenario_title: scenario.title,
    executor_model: model,
    prompt: scenario.prompt,
    criteria: criteriaText,
    transcript: timelineText || "(no transcript events)",
    workspace: workspaceText,
  };
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => replacements[key] ?? match);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function safeFilePart(value: string): string {
  const readable = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "value";
  return `${readable.slice(0, 40)}-${sha256(value)}`;
}

function isPathWithin(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
}

function validateFixtureSymlinks(root: string, current = root): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const source = join(current, entry.name);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(source);
      if (isAbsolute(target) || win32.isAbsolute(target)) {
        throw new Error(`fixture repo contains an absolute symlink: ${source}`);
      }
      let resolvedTarget: string;
      try {
        resolvedTarget = realpathSync(source);
      } catch {
        throw new Error(`fixture repo contains an unresolved symlink: ${source}`);
      }
      if (!isPathWithin(root, resolvedTarget)) {
        throw new Error(`fixture repo contains a symlink outside the fixture root: ${source}`);
      }
    } else if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") {
      validateFixtureSymlinks(root, source);
    }
  }
}

function resolveFixtureRepo(scenarioDir: string, relativeRepoPath: string, scenarioId: string): string {
  const scenarioRoot = realpathSync(scenarioDir);
  const repoPath = resolve(scenarioDir, relativeRepoPath);
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new Error(`fixture repo for scenario ${scenarioId} does not exist: ${repoPath}`);
  }
  const fixtureRoot = realpathSync(repoPath);
  if (!isPathWithin(scenarioRoot, fixtureRoot)) {
    throw new Error(`fixture repo for scenario ${scenarioId} resolves outside the scenario directory: ${repoPath}`);
  }
  validateFixtureSymlinks(fixtureRoot);
  return fixtureRoot;
}

function prepareOutputDirectory(outDir: string): void {
  try {
    const outputStat = lstatSync(outDir);
    if (!outputStat.isDirectory() || outputStat.isSymbolicLink()) {
      throw new Error(`output path must be a new directory or an empty real directory: ${outDir}`);
    }
    if (readdirSync(outDir).length > 0) {
      throw new Error(`output directory already exists and is not empty: ${outDir}`);
    }
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      mkdirSync(outDir, { recursive: true });
      return;
    }
    throw error;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeOpencodeConfig(configHome: string, value: unknown): void {
  writeJson(join(configHome, "opencode", "opencode.json"), value);
}

function executorConfig(skillsRoot: string | null, skillName: string): Record<string, unknown> {
  const permissions: Array<Record<string, string>> = [
    { action: "skill", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "deny" },
  ];
  if (skillsRoot) permissions.push({ action: "skill", resource: skillName, effect: "allow" });
  return {
    $schema: "https://opencode.ai/config.json",
    skills: skillsRoot ? [skillsRoot] : [],
    permissions,
  };
}

function graderConfig(): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    skills: [],
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  };
}

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  delete env.OPENCODE;
  delete env.OPENCODE_SESSION_ID;
  delete env.OPENCODE_TERMINAL;
  delete env.AI_AGENT;
  return { ...env, ...extra };
}

async function spawnOpencode(params: {
  opencodePath: string;
  args: string[];
  cwd: string;
  configHome: string;
  timeoutMs: number;
}): Promise<SpawnResult> {
  const started = performance.now();
  const proc = Bun.spawn([params.opencodePath, ...params.args], {
    cwd: params.cwd,
    env: cleanEnv({ XDG_CONFIG_HOME: params.configHome }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, params.timeoutMs);
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
  clearTimeout(timer);
  const wallMs = Math.round(performance.now() - started);
  if (timedOut) throw new Error(`opencode timed out after ${params.timeoutMs}ms`);
  return { stdout, stderr, exitCode, wallMs };
}

async function invokeOpenCode(params: {
  opencodePath: string;
  prompt: string;
  model: string;
  cwd: string;
  configHome: string;
  timeoutMs: number;
  auto: boolean;
}): Promise<{ parsed: ParsedOpenCodeRun; wallMs: number; stdout: string; stderr: string }> {
  const args = ["run", "--standalone", "--format", "json", "--model", params.model];
  if (params.auto) args.push("--auto");
  args.push("--archived", params.prompt);
  const result = await spawnOpencode({
    opencodePath: params.opencodePath,
    args,
    cwd: params.cwd,
    configHome: params.configHome,
    timeoutMs: params.timeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new Error(`opencode exited with code ${result.exitCode}${result.stderr.trim() ? `: ${truncate(result.stderr.trim(), 2000)}` : ""}`);
  }
  const parsed = parseOpenCodeEvents(result.stdout);
  const errorEvent = parsed.events.find((event) => event.type === "error");
  if (errorEvent) {
    throw new Error(`opencode returned an error event: ${truncate(JSON.stringify(errorEvent), 2000)}`);
  }
  if (parsed.steps === 0) {
    throw new Error(`opencode produced no completed steps${result.stderr.trim() ? `: ${truncate(result.stderr.trim(), 2000)}` : ""}`);
  }
  let stepOpen = false;
  for (const event of parsed.events) {
    if (event.type === "step_start") {
      if (stepOpen) throw new Error("opencode started a step before finishing the previous step");
      stepOpen = true;
    } else if (event.type === "step_finish") {
      if (!stepOpen || !isRecord(event.part)) throw new Error("opencode returned an unmatched or malformed step finish");
      stepOpen = false;
    }
  }
  const lastEvent = parsed.events.at(-1);
  if (stepOpen || lastEvent?.type !== "step_finish" || !isRecord(lastEvent.part) || lastEvent.part.reason !== "stop") {
    throw new Error("opencode did not complete its final step");
  }
  if (parsed.assistantText.trim() === "" && parsed.toolCalls.length === 0) {
    throw new Error("opencode returned no assistant response or tool calls");
  }
  return { parsed, wallMs: result.wallMs, stdout: result.stdout, stderr: result.stderr };
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = Buffer.from(proc.stderr).toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
  return Buffer.from(proc.stdout).toString("utf8");
}

function initGitFixture(workspaceDir: string): void {
  runGit(workspaceDir, ["init", "-q"]);
  runGit(workspaceDir, ["config", "user.email", "skill-eval@example.invalid"]);
  runGit(workspaceDir, ["config", "user.name", "Skill Eval Fixture"]);
  runGit(workspaceDir, ["add", "-A"]);
  runGit(workspaceDir, ["commit", "-qm", "fixture baseline"]);
}

function copyDirectoryContents(sourceDir: string, targetDir: string): void {
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true });
      copyDirectoryContents(source, target);
    } else if (entry.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else {
      cpSync(source, target);
    }
  }
}

function populateFixture(workspaceDir: string, scenario: ScenarioSpec, scenarioDir: string): void {
  mkdirSync(workspaceDir, { recursive: true });
  if (scenario.fixture.files) {
    for (const [relativePath, content] of Object.entries(scenario.fixture.files)) {
      const target = join(workspaceDir, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  } else if (scenario.fixture.repo) {
    copyDirectoryContents(resolve(scenarioDir, scenario.fixture.repo), workspaceDir);
    validateFixtureSymlinks(realpathSync(workspaceDir));
  }
  initGitFixture(workspaceDir);
}

function walkWorkspace(root: string, current = ""): Array<{ relativePath: string; absolutePath: string }> {
  const entries: Array<{ relativePath: string; absolutePath: string }> = [];
  const directory = current ? join(root, current) : root;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const relativePath = current ? `${current}/${entry.name}` : entry.name;
    const absolutePath = join(root, relativePath);
    if (entry.isDirectory()) {
      entries.push(...walkWorkspace(root, relativePath));
    } else if (entry.isFile()) {
      entries.push({ relativePath, absolutePath });
    }
  }
  return entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

export function captureWorkspaceSnapshot(workspaceDir: string): WorkspaceSnapshot {
  const status = runGit(workspaceDir, ["status", "--short"]).trim();
  const unstaged = runGit(workspaceDir, ["diff", "--no-color"]).trim();
  const staged = runGit(workspaceDir, ["diff", "--cached", "--no-color"]).trim();
  const gitDiff = [unstaged, staged].filter(Boolean).join("\n\n");
  const files: Record<string, string> = {};
  let totalBytes = 0;
  for (const entry of walkWorkspace(workspaceDir).slice(0, 80)) {
    let size = 0;
    try {
      const stats = statSync(entry.absolutePath);
      size = stats.size;
    } catch {
      continue;
    }
    if (size > 30000 || totalBytes + size > 200000) continue;
    const buffer = readFileSync(entry.absolutePath);
    if (buffer.includes(0)) continue;
    files[entry.relativePath] = buffer.toString("utf8");
    totalBytes += size;
  }
  return { gitStatus: status, gitDiff, files };
}

type ReadoutRunInput = {
  model: string;
  scenarioId: string;
  scenarioType: ScenarioType;
  critical: boolean;
  arm: Arm;
  criteria: Array<{ id: string; pass: boolean }>;
};

export function computeReadout(
  scenarios: ScenarioSpec[],
  models: string[],
  runs: ReadoutRunInput[],
): Readout {
  const rows: ReadoutRow[] = [];
  const perScenario: ScenarioReadoutRow[] = [];
  for (const model of models) {
    const modelRuns = runs.filter((run) => run.model === model);
    if (modelRuns.length === 0) throw new Error(`no runs recorded for model ${model}`);
    const withoutRuns = modelRuns.filter((run) => run.arm === "without");
    const withRuns = modelRuns.filter((run) => run.arm === "with");
    const withoutPassed = withoutRuns.reduce((sum, run) => sum + run.criteria.filter((criterion) => criterion.pass).length, 0);
    const withoutTotal = withoutRuns.reduce((sum, run) => sum + run.criteria.length, 0);
    const withPassed = withRuns.reduce((sum, run) => sum + run.criteria.filter((criterion) => criterion.pass).length, 0);
    const withTotal = withRuns.reduce((sum, run) => sum + run.criteria.length, 0);
    const withoutScore = withoutTotal > 0 ? withoutPassed / withoutTotal : 0;
    const withScore = withTotal > 0 ? withPassed / withTotal : 0;
    rows.push({
      model,
      withoutPassed,
      withoutTotal,
      withoutScore,
      withPassed,
      withTotal,
      withScore,
      delta: withScore - withoutScore,
    });

    for (const scenario of scenarios) {
      const withoutRun = withoutRuns.find((run) => run.scenarioId === scenario.id);
      const withRun = withRuns.find((run) => run.scenarioId === scenario.id);
      if (!withoutRun || !withRun) throw new Error(`missing without/with runs for ${model} / ${scenario.id}`);
      const scenarioWithoutPassed = withoutRun.criteria.filter((criterion) => criterion.pass).length;
      const scenarioWithPassed = withRun.criteria.filter((criterion) => criterion.pass).length;
      const scenarioWithoutScore = scenarioWithoutPassed / scenario.criteria.length;
      const scenarioWithScore = scenarioWithPassed / scenario.criteria.length;
      const negative = scenarioWithPassed < scenarioWithoutPassed;
      perScenario.push({
        model,
        scenarioId: scenario.id,
        scenarioType: scenario.type,
        critical: scenario.critical,
        withoutPassed: scenarioWithoutPassed,
        withoutTotal: scenario.criteria.length,
        withoutScore: scenarioWithoutScore,
        withPassed: scenarioWithPassed,
        withTotal: scenario.criteria.length,
        withScore: scenarioWithScore,
        delta: scenarioWithScore - scenarioWithoutScore,
        negative,
      });
    }
  }

  const universalFailures: UniversalFailure[] = [];
  for (const scenario of scenarios) {
    for (const criterion of scenario.criteria) {
      const withCriterionRuns: boolean[] = [];
      for (const model of models) {
        const run = runs.find(
          (entry) => entry.model === model && entry.scenarioId === scenario.id && entry.arm === "with",
        );
        const verdict = run?.criteria.find((entry) => entry.id === criterion.id);
        if (verdict) withCriterionRuns.push(verdict.pass);
      }
      const total = withCriterionRuns.length;
      const passed = withCriterionRuns.filter(Boolean).length;
      if (total === 0 || passed === 0) {
        universalFailures.push({ scenarioId: scenario.id, criterionId: criterion.id, passed, total });
      }
    }
  }

  const regressions: Regression[] = perScenario
    .filter((row) => row.negative)
    .map((row) => ({
      model: row.model,
      scenarioId: row.scenarioId,
      critical: row.critical,
      withoutScore: row.withoutScore,
      withScore: row.withScore,
      delta: row.delta,
    }));

  const verdict = universalFailures.length > 0 || regressions.some((regression) => regression.critical)
    ? "not-ready"
    : "ready";
  return { rows, perScenario, universalFailures, regressions, verdict };
}

function formatScore(passed: number, total: number, score: number): string {
  return `${score.toFixed(3)} (${passed}/${total})`;
}

function formatDelta(delta: number): string {
  const normalized = Math.abs(delta) < 0.0005 ? 0 : delta;
  return `${normalized > 0 ? "+" : ""}${normalized.toFixed(3)}`;
}

function formatSeconds(wallMs: number): string {
  return `${(wallMs / 1000).toFixed(2)}s`;
}

function formatTokens(tokens: TokenUsage): string {
  return `input=${tokens.input},output=${tokens.output},reasoning=${tokens.reasoning},cache_read=${tokens.cacheRead},cache_write=${tokens.cacheWrite}`;
}

export function renderManifest(manifest: EvalManifest, manifestPath: string): string {
  const lines: string[] = [];
  lines.push(`Skill eval: ${manifest.name}`);
  lines.push(`Skill: ${manifest.skill.name} (${manifest.skill.sourcePath}, sha256 ${manifest.skill.sha256.slice(0, 12)})`);
  lines.push(`Scenarios: ${manifest.scenarios.length} (${manifest.scenarioFile.name})`);
  lines.push(`Grader model: ${manifest.grader.model}`);
  lines.push(
    `Grader prompt: version ${manifest.grader.promptVersion}, sha256 ${manifest.grader.promptSha256} (full prompt recorded in manifest)`,
  );
  lines.push(`Manifest: ${pathToFileURL(manifestPath).href}`);
  lines.push("");
  lines.push("Readout (model | without | with | delta)");
  lines.push("| model | without | with | delta |");
  lines.push("|---|---:|---:|---:|");
  for (const row of manifest.readout.rows) {
    lines.push(
      `| ${row.model} | ${formatScore(row.withoutPassed, row.withoutTotal, row.withoutScore)} | ${formatScore(row.withPassed, row.withTotal, row.withScore)} | ${formatDelta(row.delta)} |`,
    );
  }
  lines.push("");
  lines.push("Per-scenario readout");
  lines.push("| model | scenario | type | critical | without | with | delta |");
  lines.push("|---|---|---|---|---:|---:|---:|");
  for (const row of manifest.readout.perScenario) {
    lines.push(
      `| ${row.model} | ${row.scenarioId} | ${row.scenarioType} | ${row.critical ? "yes" : "no"} | ${formatScore(row.withoutPassed, row.withoutTotal, row.withoutScore)} | ${formatScore(row.withPassed, row.withTotal, row.withScore)} | ${formatDelta(row.delta)} |`,
    );
  }
  lines.push("");
  lines.push("Run metrics");
  for (const run of manifest.runs) {
    lines.push(
      `- model=${run.model} scenario=${run.scenarioId} arm=${run.arm} criteria=${run.passed}/${run.total} executor_wall=${formatSeconds(run.executor.wallMs)} executor_tokens=${formatTokens(run.executor.tokens)} executor_cost=${run.executor.cost} grader_wall=${formatSeconds(run.grader.wallMs)} grader_tokens=${formatTokens(run.grader.tokens)} grader_cost=${run.grader.cost} skill_activated=${run.executor.skillActivated ? "yes" : "no"} transcript=${run.transcriptUrl}`,
    );
  }
  lines.push("");
  lines.push("Criterion verdicts");
  for (const run of manifest.runs) {
    for (const criterion of run.criteria) {
      lines.push(
        `- [${criterion.pass ? "PASS" : "FAIL"}] model=${run.model} scenario=${run.scenarioId} arm=${run.arm} criterion=${criterion.id} grader=${criterion.graderModel} transcript=${criterion.transcriptUrl}`,
      );
    }
  }
  lines.push("");
  lines.push("Universal failures (0% with skill on across all models)");
  if (manifest.universalFailures.length === 0) {
    lines.push("- none");
  } else {
    for (const failure of manifest.universalFailures) {
      lines.push(
        `- scenario=${failure.scenarioId} criterion=${failure.criterionId} with=${failure.passed}/${failure.total}`,
      );
    }
  }
  lines.push("");
  lines.push("Regressions (negative per-scenario delta; critical ones block release)");
  if (manifest.regressions.length === 0) {
    lines.push("- none");
  } else {
    for (const regression of manifest.regressions) {
      lines.push(
        `- model=${regression.model} scenario=${regression.scenarioId} critical=${regression.critical ? "yes" : "no"} without=${regression.withoutScore.toFixed(3)} with=${regression.withScore.toFixed(3)} delta=${formatDelta(regression.delta)}`,
      );
    }
  }
  lines.push("");
  lines.push(`Release gate: ${manifest.verdict}`);
  return lines.join("\n");
}

export async function runSkillEval(options: EvalOptions): Promise<EvalResult> {
  const overallStart = performance.now();
  const startedAt = new Date().toISOString();
  const skill = loadSkill(options.skillPath);
  const skillSourcePath = resolve(options.skillPath);
  const scenarioPath = resolve(options.scenarioPath);
  if (!existsSync(scenarioPath)) throw new Error(`scenario file does not exist: ${options.scenarioPath}`);
  const scenarioDir = dirname(scenarioPath);
  let rawScenario: unknown;
  try {
    rawScenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  } catch (error) {
    throw new Error(`scenario file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const scenarioFile = validateScenarioFile(rawScenario, scenarioPath);
  const models = options.models?.length ? options.models : scenarioFile.models;
  if (!models?.length) throw new Error("no executor models configured; pass --model or set models in the scenario file");
  const graderModel = options.graderModel ?? scenarioFile.grader?.model ?? (models.length === 1 ? models[0] : undefined);
  if (!graderModel) {
    throw new Error("no grader model configured; pass --grader-model or set grader.model in the scenario file");
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error("--timeout-ms must be a positive number");
  }
  const timeoutMs = Math.round(options.timeoutMs ?? 300000);
  const opencodePath = options.opencodePath ?? process.env.TRACER_SKILL_EVAL_OPENCODE ?? "opencode";
  const outDir = options.outDir ? resolve(options.outDir) : mkdtempSync(join(tmpdir(), "tracer-skill-eval-"));
  prepareOutputDirectory(outDir);

  for (const scenario of scenarioFile.scenarios) {
    if (!scenario.fixture.repo) continue;
    resolveFixtureRepo(scenarioDir, scenario.fixture.repo, scenario.id);
  }

  const skillRoot = join(outDir, "skill-root");
  rmSync(skillRoot, { recursive: true, force: true });
  mkdirSync(skillRoot, { recursive: true });
  cpSync(skill.rootDir, join(skillRoot, skill.name), { recursive: true });
  const graderConfigHome = join(outDir, "configs", "grader");
  writeOpencodeConfig(graderConfigHome, graderConfig());

  const runs: ArmRunRecord[] = [];
  for (const model of models) {
    for (const scenario of scenarioFile.scenarios) {
      for (const arm of ["without", "with"] as const) {
        const workspaceDir = join(outDir, "workspaces", safeFilePart(model), safeFilePart(scenario.id), arm);
        rmSync(workspaceDir, { recursive: true, force: true });
        populateFixture(workspaceDir, scenario, scenarioDir);

        const configHome = join(outDir, "configs", safeFilePart(model), safeFilePart(scenario.id), arm);
        writeOpencodeConfig(configHome, executorConfig(arm === "with" ? skillRoot : null, skill.name));
        const executor = await invokeOpenCode({
          opencodePath,
          prompt: scenario.prompt,
          model,
          cwd: workspaceDir,
          configHome,
          timeoutMs,
          auto: true,
        });
        if (arm === "without" && executor.parsed.skillCalls.length > 0) {
          throw new Error(
            `skill isolation failure: without-skill run invoked skill tool: ${executor.parsed.skillCalls.join(", ")}`,
          );
        }
        const skillActivated = executor.parsed.skillCalls.includes(skill.name);
        const snapshot = captureWorkspaceSnapshot(workspaceDir);

        const graderCwd = join(outDir, "grader-work", safeFilePart(model), safeFilePart(scenario.id), arm);
        mkdirSync(graderCwd, { recursive: true });
        const graderPrompt = buildGraderPrompt(GRADER_PROMPT_TEMPLATE, {
          scenario,
          arm,
          model,
          transcript: executor.parsed,
          snapshot,
        });
        const transcriptPath = join(
          outDir,
          "transcripts",
          `${safeFilePart(model)}--${safeFilePart(scenario.id)}--${arm}.transcript.json`,
        );
        const transcriptUrl = pathToFileURL(transcriptPath).href;

        let grader;
        try {
          grader = await invokeOpenCode({
            opencodePath,
            prompt: graderPrompt,
            model: graderModel,
            cwd: graderCwd,
            configHome: graderConfigHome,
            timeoutMs,
            auto: false,
          });
        } catch (error) {
          writeJson(transcriptPath, {
            schemaVersion: 1,
            scenario: { id: scenario.id, type: scenario.type, title: scenario.title, critical: scenario.critical, prompt: scenario.prompt, criteria: scenario.criteria },
            arm,
            model,
            skill: { name: skill.name, sourcePath: skillSourcePath },
            executor: {
              model,
              sessionId: executor.parsed.sessionId,
              wallMs: executor.wallMs,
              tokens: executor.parsed.tokens,
              cost: executor.parsed.cost,
              steps: executor.parsed.steps,
              skillActivated,
              skillCalls: executor.parsed.skillCalls,
              events: executor.parsed.events,
            },
            workspaceSnapshot: snapshot,
            grader: { model: graderModel, promptVersion: GRADER_PROMPT_VERSION, prompt: graderPrompt, error: error instanceof Error ? error.message : String(error) },
            transcriptPath,
            transcriptUrl,
          });
          throw new Error(
            `grader invocation failed for ${model} / ${scenario.id} / ${arm}: ${error instanceof Error ? error.message : String(error)} (transcript: ${transcriptUrl})`,
          );
        }

        if (!grader.parsed.assistantText.trim()) {
          writeJson(transcriptPath, {
            schemaVersion: 1,
            scenario: { id: scenario.id, type: scenario.type, title: scenario.title, critical: scenario.critical, prompt: scenario.prompt, criteria: scenario.criteria },
            arm,
            model,
            skill: { name: skill.name, sourcePath: skillSourcePath },
            executor: {
              model,
              sessionId: executor.parsed.sessionId,
              wallMs: executor.wallMs,
              tokens: executor.parsed.tokens,
              cost: executor.parsed.cost,
              steps: executor.parsed.steps,
              skillActivated,
              skillCalls: executor.parsed.skillCalls,
              events: executor.parsed.events,
            },
            workspaceSnapshot: snapshot,
            grader: { model: graderModel, promptVersion: GRADER_PROMPT_VERSION, prompt: graderPrompt, sessionId: grader.parsed.sessionId, wallMs: grader.wallMs, tokens: grader.parsed.tokens, cost: grader.parsed.cost, steps: grader.parsed.steps, rawResponse: grader.parsed.assistantText, events: grader.parsed.events },
            transcriptPath,
            transcriptUrl,
          });
          throw new Error(`grader returned no text for ${model} / ${scenario.id} / ${arm} (transcript: ${transcriptUrl})`);
        }

        let verdicts: GraderCriterionVerdict[];
        try {
          verdicts = parseGraderVerdicts(grader.parsed.assistantText, scenario.criteria);
        } catch (error) {
          writeJson(transcriptPath, {
            schemaVersion: 1,
            scenario: { id: scenario.id, type: scenario.type, title: scenario.title, critical: scenario.critical, prompt: scenario.prompt, criteria: scenario.criteria },
            arm,
            model,
            skill: { name: skill.name, sourcePath: skillSourcePath },
            executor: {
              model,
              sessionId: executor.parsed.sessionId,
              wallMs: executor.wallMs,
              tokens: executor.parsed.tokens,
              cost: executor.parsed.cost,
              steps: executor.parsed.steps,
              skillActivated,
              skillCalls: executor.parsed.skillCalls,
              events: executor.parsed.events,
            },
            workspaceSnapshot: snapshot,
            grader: {
              model: graderModel,
              promptVersion: GRADER_PROMPT_VERSION,
              prompt: graderPrompt,
              sessionId: grader.parsed.sessionId,
              wallMs: grader.wallMs,
              tokens: grader.parsed.tokens,
              cost: grader.parsed.cost,
              steps: grader.parsed.steps,
              rawResponse: grader.parsed.assistantText,
              events: grader.parsed.events,
              error: error instanceof Error ? error.message : String(error),
            },
            transcriptPath,
            transcriptUrl,
          });
          throw new Error(
            `grader returned an invalid verdict for ${model} / ${scenario.id} / ${arm}: ${error instanceof Error ? error.message : String(error)} (transcript: ${transcriptUrl})`,
          );
        }

        const criteria: CriterionRecord[] = verdicts.map((verdict) => ({
          ...verdict,
          graderModel,
          transcriptPath,
          transcriptUrl,
        }));
        const passed = criteria.filter((criterion) => criterion.pass).length;
        const total = criteria.length;

        writeJson(transcriptPath, {
          schemaVersion: 1,
          scenario: {
            id: scenario.id,
            type: scenario.type,
            title: scenario.title,
            critical: scenario.critical,
            prompt: scenario.prompt,
            criteria: scenario.criteria,
          },
          arm,
          model,
          skill: { name: skill.name, sourcePath: skillSourcePath },
          executor: {
            model,
            sessionId: executor.parsed.sessionId,
            wallMs: executor.wallMs,
            tokens: executor.parsed.tokens,
            cost: executor.parsed.cost,
            steps: executor.parsed.steps,
            skillActivated,
            skillCalls: executor.parsed.skillCalls,
            events: executor.parsed.events,
          },
          workspaceSnapshot: snapshot,
          grader: {
            model: graderModel,
            promptVersion: GRADER_PROMPT_VERSION,
            prompt: graderPrompt,
            sessionId: grader.parsed.sessionId,
            wallMs: grader.wallMs,
            tokens: grader.parsed.tokens,
            cost: grader.parsed.cost,
            steps: grader.parsed.steps,
            rawResponse: grader.parsed.assistantText,
            events: grader.parsed.events,
            verdicts,
          },
          criteriaVerdicts: criteria,
          transcriptPath,
          transcriptUrl,
        });

        runs.push({
          scenarioId: scenario.id,
          scenarioType: scenario.type,
          scenarioTitle: scenario.title,
          critical: scenario.critical,
          arm,
          model,
          criteria,
          passed,
          total,
          score: total > 0 ? passed / total : 0,
          executor: {
            model,
            sessionId: executor.parsed.sessionId,
            wallMs: executor.wallMs,
            tokens: executor.parsed.tokens,
            cost: executor.parsed.cost,
            steps: executor.parsed.steps,
            skillActivated,
            skillCalls: executor.parsed.skillCalls,
          },
          grader: {
            model: graderModel,
            sessionId: grader.parsed.sessionId,
            wallMs: grader.wallMs,
            tokens: grader.parsed.tokens,
            cost: grader.parsed.cost,
            steps: grader.parsed.steps,
          },
          transcriptPath,
          transcriptUrl,
        });
      }
    }
  }

  const readout = computeReadout(
    scenarioFile.scenarios,
    models,
    runs.map((run) => ({
      model: run.model,
      scenarioId: run.scenarioId,
      scenarioType: run.scenarioType,
      critical: run.critical,
      arm: run.arm,
      criteria: run.criteria.map((criterion) => ({ id: criterion.id, pass: criterion.pass })),
    })),
  );
  const finishedAt = new Date().toISOString();
  const manifest: EvalManifest = {
    schemaVersion: 1,
    name: scenarioFile.name,
    ...(scenarioFile.description ? { description: scenarioFile.description } : {}),
    startedAt,
    finishedAt,
    wallMs: Math.round(performance.now() - overallStart),
    skill: { name: skill.name, sourcePath: resolve(options.skillPath), sha256: sha256(skill.content) },
    scenarioFile: { name: scenarioFile.name, path: scenarioPath },
    scenarios: scenarioFile.scenarios,
    models,
    grader: {
      model: graderModel,
      promptVersion: GRADER_PROMPT_VERSION,
      promptSha256: sha256(GRADER_PROMPT_TEMPLATE),
      prompt: GRADER_PROMPT_TEMPLATE,
    },
    runs,
    readout,
    universalFailures: readout.universalFailures,
    regressions: readout.regressions,
    verdict: readout.verdict,
  };
  const manifestPath = join(outDir, "manifest.json");
  writeJson(manifestPath, manifest);
  const output = renderManifest(manifest, manifestPath);
  writeFileSync(join(outDir, "readout.txt"), `${output}\n`);
  return { outDir, manifestPath, manifest, output };
}

const USAGE = `Usage: bun tooling/skill-eval/skill-eval.ts --skill <path> --scenarios <path> [options]

Required:
  --skill <path>          Directory containing SKILL.md, or a SKILL.md file
  --scenarios <path>      Scenario JSON file

Options:
  --model <ref>           Executor model (repeatable; overrides scenario models)
  --grader-model <ref>    Model grader (overrides scenario grader.model)
  --out <dir>             Output directory for manifest, transcripts, and fixtures
  --timeout-ms <ms>       Per-model-call timeout (default 300000)
  --opencode <path>       OpenCode executable (default: opencode)
  --help                  Show this help`;

export function parseCliArgs(argv: string[]): EvalOptions & { help?: boolean } {
  let skillPath: string | undefined;
  let scenarioPath: string | undefined;
  const models: string[] = [];
  let graderModel: string | undefined;
  let outDir: string | undefined;
  let timeoutMs: number | undefined;
  let opencodePath: string | undefined;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = (): string => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--skill":
        skillPath = takeValue();
        break;
      case "--scenarios":
        scenarioPath = takeValue();
        break;
      case "--model":
        models.push(takeValue());
        break;
      case "--grader-model":
        graderModel = takeValue();
        break;
      case "--out":
        outDir = takeValue();
        break;
      case "--timeout-ms": {
        const raw = takeValue();
        timeoutMs = Number(raw);
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout-ms must be a positive integer");
        break;
      }
      case "--opencode":
        opencodePath = takeValue();
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (help) return { skillPath: skillPath ?? "", scenarioPath: scenarioPath ?? "", help: true };
  if (!skillPath) throw new Error("--skill is required");
  if (!scenarioPath) throw new Error("--scenarios is required");
  return {
    skillPath,
    scenarioPath,
    ...(models.length > 0 ? { models } : {}),
    ...(graderModel ? { graderModel } : {}),
    ...(outDir ? { outDir } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(opencodePath ? { opencodePath } : {}),
  };
}

if (import.meta.main) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
    } else {
      const result = await runSkillEval(options);
      console.log(result.output);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
