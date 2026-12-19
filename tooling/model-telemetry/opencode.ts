import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { identityObservation, type IdentityObservation } from "./lib";

export const OPENCODE_STORE_ENV = "TRACER_OPENCODE_STORE";

export function defaultOpenCodeStorePath(): string {
  return process.env[OPENCODE_STORE_ENV] ?? join(homedir(), ".local/share/opencode/opencode.db");
}

export type OpenCodeModelRef = {
  id: string | null;
  providerId: string | null;
  variant: string | null;
};

export type OpenCodeMessageMetadata = {
  type: string;
  timeCreated: number | null;
  model: OpenCodeModelRef | null;
  timeCreatedInner: number | null;
  timeCompletedInner: number | null;
};

export type OpenCodeToolPartMetadata = {
  name: string | null;
  status: string | null;
};

export type OpenCodeSessionMetadata = {
  sessionId: string;
  parentSessionId: string | null;
  directory: string;
  version: string | null;
  model: OpenCodeModelRef | null;
  cost: number | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  tokensReasoning: number | null;
  tokensCacheRead: number | null;
  tokensCacheWrite: number | null;
  timeCreated: number | null;
  timeUpdated: number | null;
  messages: OpenCodeMessageMetadata[];
  toolParts: OpenCodeToolPartMetadata[];
  skillNames: string[];
};

export type OpenCodeSummary = {
  observedModel: IdentityObservation;
  observedProvider: IdentityObservation;
  observedReasoningEffort: IdentityObservation;
  assistantMessages: number;
  toolCalls: number;
  subagentCalls: number;
  toolErrors: number;
  compactionCount: number;
  operatorMessages: number | null;
  firstAt: string | null;
  lastAt: string | null;
  wallSeconds: number | null;
  activeSeconds: number | null;
  contextPromptTokens: null;
  lastStepCompletionTokens: null;
  contextTotalTokens: null;
  cumulativeInputTokens: number | null;
  cumulativeOutputTokens: number | null;
  cumulativeReasoningTokens: number | null;
  cumulativeCacheReadTokens: number | null;
  cumulativeCacheWriteTokens: number | null;
  recordedCost: number | null;
  successful: null;
  skills: string[];
  parentSessionId: string | null;
};

export type OpenCodeStoreReadResult =
  | { status: "ok"; sessions: OpenCodeSessionMetadata[] }
  | { status: "missing" }
  | { status: "error"; problem: string };

const requiredColumns: Record<string, string[]> = {
  session_v2: [
    "id",
    "parent_id",
    "directory",
    "version",
    "model",
    "cost",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "tokens_cache_read",
    "tokens_cache_write",
    "time_created",
    "time_updated",
  ],
  session_message: ["session_id", "type", "seq", "time_created", "data"],
  session_part: ["session_id", "type", "data"],
};

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseModelRef(raw: unknown): OpenCodeModelRef | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      id: stringOrNull(parsed.id),
      providerId: stringOrNull(parsed.providerID),
      variant: stringOrNull(parsed.variant),
    };
  } catch {
    return null;
  }
}

function validateSchema(db: Database): string | null {
  for (const [table, expected] of Object.entries(requiredColumns)) {
    const columns = new Set(
      (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map((row) => row.name).filter((name): name is string => typeof name === "string"),
    );
    if (columns.size === 0) return `schema changed: table ${table} is missing`;
    const missing = expected.filter((column) => !columns.has(column));
    if (missing.length) return `schema changed: ${table} is missing columns ${missing.join(", ")}`;
  }
  return null;
}

export function readOpenCodeStore(storePath: string): OpenCodeStoreReadResult {
  if (!existsSync(storePath)) return { status: "missing" };
  let db: Database | null = null;
  try {
    db = new Database(storePath, { readonly: true });
    const schemaProblem = validateSchema(db);
    if (schemaProblem) return { status: "error", problem: schemaProblem };

    const sessionRows = db
      .query(
        `SELECT id, parent_id, directory, version, model, cost,
                tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
                time_created, time_updated
         FROM session_v2 ORDER BY id`,
      )
      .all() as Array<Record<string, unknown>>;

    const messageRows = db
      .query(
        `SELECT session_id, type, time_created,
                json_extract(data, '$.model.id') AS model_id,
                json_extract(data, '$.model.providerID') AS provider_id,
                json_extract(data, '$.model.variant') AS variant,
                json_extract(data, '$.time.created') AS inner_created,
                json_extract(data, '$.time.completed') AS inner_completed
         FROM session_message ORDER BY session_id, seq`,
      )
      .all() as Array<Record<string, unknown>>;

    const partRows = db
      .query(
        `SELECT session_id,
                json_extract(data, '$.name') AS name,
                json_extract(data, '$.state.status') AS status
         FROM session_part WHERE type = 'tool' ORDER BY session_id, message_id, ordinal`,
      )
      .all() as Array<Record<string, unknown>>;

    // Skill names only: completed skill tool calls, skill activation messages and
    // skills attached to user messages. Tool inputs, outputs and texts are never selected.
    const skillRows = db
      .query(
        `SELECT session_id, json_extract(data, '$.state.metadata.name') AS name
         FROM session_part
         WHERE type = 'tool'
           AND json_extract(data, '$.name') = 'skill'
           AND json_extract(data, '$.state.status') = 'completed'
           AND json_type(data, '$.state.metadata.name') = 'text'
         UNION ALL
         SELECT session_id, json_extract(data, '$.name') AS name
         FROM session_message
         WHERE type = 'skill' AND json_type(data, '$.name') = 'text'
         UNION ALL
         SELECT message.session_id, json_extract(attachment.value, '$.name') AS name
         FROM session_message AS message, json_each(message.data, '$.skills') AS attachment
         WHERE message.type = 'user'
           AND json_type(message.data, '$.skills') = 'array'
           AND attachment.type = 'object'
           AND json_type(attachment.value, '$.name') = 'text'`,
      )
      .all() as Array<Record<string, unknown>>;

    const skillNamesBySession = new Map<string, Set<string>>();
    for (const row of skillRows) {
      const sessionId = stringOrNull(row.session_id);
      const name = stringOrNull(row.name);
      if (!sessionId || !name) continue;
      const names = skillNamesBySession.get(sessionId) ?? new Set<string>();
      names.add(name);
      skillNamesBySession.set(sessionId, names);
    }

    const messagesBySession = new Map<string, OpenCodeMessageMetadata[]>();
    for (const row of messageRows) {
      const sessionId = stringOrNull(row.session_id);
      if (!sessionId) continue;
      const list = messagesBySession.get(sessionId) ?? [];
      const model =
        row.model_id || row.provider_id || row.variant
          ? {
              id: stringOrNull(row.model_id),
              providerId: stringOrNull(row.provider_id),
              variant: stringOrNull(row.variant),
            }
          : null;
      list.push({
        type: stringOrNull(row.type) ?? "",
        timeCreated: numberOrNull(row.time_created),
        model,
        timeCreatedInner: numberOrNull(row.inner_created),
        timeCompletedInner: numberOrNull(row.inner_completed),
      });
      messagesBySession.set(sessionId, list);
    }

    const partsBySession = new Map<string, OpenCodeToolPartMetadata[]>();
    for (const row of partRows) {
      const sessionId = stringOrNull(row.session_id);
      if (!sessionId) continue;
      const list = partsBySession.get(sessionId) ?? [];
      list.push({ name: stringOrNull(row.name), status: stringOrNull(row.status) });
      partsBySession.set(sessionId, list);
    }

    const sessions: OpenCodeSessionMetadata[] = sessionRows.map((row) => {
      const sessionId = stringOrNull(row.id) ?? "";
      return {
        sessionId,
        parentSessionId: stringOrNull(row.parent_id),
        directory: stringOrNull(row.directory) ?? "",
        version: stringOrNull(row.version),
        model: parseModelRef(row.model),
        cost: numberOrNull(row.cost),
        tokensInput: numberOrNull(row.tokens_input),
        tokensOutput: numberOrNull(row.tokens_output),
        tokensReasoning: numberOrNull(row.tokens_reasoning),
        tokensCacheRead: numberOrNull(row.tokens_cache_read),
        tokensCacheWrite: numberOrNull(row.tokens_cache_write),
        timeCreated: numberOrNull(row.time_created),
        timeUpdated: numberOrNull(row.time_updated),
        messages: messagesBySession.get(sessionId) ?? [],
        toolParts: partsBySession.get(sessionId) ?? [],
        skillNames: [...(skillNamesBySession.get(sessionId) ?? [])].sort(),
      };
    });
    return { status: "ok", sessions };
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { status: "error", problem: `unreadable: ${detail}` };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function isoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function summarizeOpenCodeSession(session: OpenCodeSessionMetadata): OpenCodeSummary {
  const models = new Set<string>();
  const providers = new Set<string>();
  const efforts = new Set<string>();
  let assistantMessages = 0;
  let compactionCount = 0;
  let operatorMessages = 0;
  let activeMs = 0;
  let timedAssistantMessages = 0;
  let firstMs: number | null = null;
  let lastMs: number | null = null;
  let hasMessageTimes = false;

  const validTime = (value: number | null | undefined): value is number =>
    value !== null && value !== undefined && Number.isFinite(value);
  const includeTime = (value: number | null | undefined): void => {
    if (!validTime(value)) return;
    if (firstMs === null || value < firstMs) firstMs = value;
    if (lastMs === null || value > lastMs) lastMs = value;
  };
  const earliestTime = (...values: Array<number | null | undefined>): number | null => {
    let earliest: number | null = null;
    for (const value of values) {
      if (!validTime(value)) continue;
      if (earliest === null || value < earliest) earliest = value;
    }
    return earliest;
  };

  if (session.model?.id) models.add(session.model.id);
  if (session.model?.providerId) providers.add(session.model.providerId);
  if (session.model?.variant) efforts.add(session.model.variant);
  includeTime(session.timeCreated);

  for (const message of session.messages) {
    const messageStart = earliestTime(message.timeCreated, message.timeCreatedInner);
    if (validTime(messageStart)) hasMessageTimes = true;
    includeTime(messageStart);
    if (message.type === "user" && session.parentSessionId === null) operatorMessages++;
    if (message.type === "compaction") compactionCount++;
    if (message.type !== "assistant") continue;
    assistantMessages++;
    if (message.model?.id) models.add(message.model.id);
    if (message.model?.providerId) providers.add(message.model.providerId);
    if (message.model?.variant) efforts.add(message.model.variant);
    const started = earliestTime(message.timeCreatedInner, message.timeCreated);
    const completed = validTime(message.timeCompletedInner) ? message.timeCompletedInner : null;
    if (started !== null && completed !== null && completed >= started) {
      activeMs += completed - started;
      timedAssistantMessages++;
      includeTime(completed);
      hasMessageTimes = true;
    } else if (started === null) {
      includeTime(completed);
      if (validTime(completed)) hasMessageTimes = true;
    }
  }
  if (!hasMessageTimes) includeTime(session.timeUpdated);

  const toolCalls = session.toolParts.length;
  const toolErrors = session.toolParts.filter((part) => part.status === "error").length;
  const subagentCalls = session.toolParts.filter((part) => part.name === "subagent" || part.name === "task" || part.name === "agent").length;

  return {
    observedModel: identityObservation(models),
    observedProvider: identityObservation(providers),
    observedReasoningEffort: identityObservation(efforts),
    assistantMessages,
    toolCalls,
    subagentCalls,
    toolErrors,
    compactionCount,
    operatorMessages: session.parentSessionId === null ? operatorMessages : null,
    firstAt: isoFromMs(firstMs),
    lastAt: isoFromMs(lastMs),
    wallSeconds: firstMs !== null && lastMs !== null && lastMs >= firstMs ? Math.round((lastMs - firstMs) / 1000) : null,
    activeSeconds: timedAssistantMessages > 0 ? Math.round(activeMs / 1000) : null,
    contextPromptTokens: null,
    lastStepCompletionTokens: null,
    contextTotalTokens: null,
    cumulativeInputTokens: session.tokensInput,
    cumulativeOutputTokens: session.tokensOutput,
    cumulativeReasoningTokens: session.tokensReasoning,
    cumulativeCacheReadTokens: session.tokensCacheRead,
    cumulativeCacheWriteTokens: session.tokensCacheWrite,
    recordedCost: session.cost,
    successful: null,
    skills: [...new Set(session.skillNames)].sort(),
    parentSessionId: session.parentSessionId,
  };
}
