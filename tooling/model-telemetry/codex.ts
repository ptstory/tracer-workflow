// Reads token totals from a saved `codex exec --json` log. Only the thread id
// and numeric usage fields are read; message, reasoning and command events are
// skipped without keeping any of their content.

export type CodexLogSummary = {
  threadId: string | null;
  turns: number;
  cumulativeInputTokens: number | null;
  cumulativeCacheReadTokens: number | null;
  cumulativeCacheWriteTokens: number | null;
  cumulativeOutputTokens: number | null;
  cumulativeReasoningTokens: number | null;
};

const USAGE_FIELDS = {
  cumulativeInputTokens: "input_tokens",
  cumulativeCacheReadTokens: "cached_input_tokens",
  cumulativeCacheWriteTokens: "cache_write_input_tokens",
  cumulativeOutputTokens: "output_tokens",
  cumulativeReasoningTokens: "reasoning_output_tokens",
} as const;

type TokenField = keyof typeof USAGE_FIELDS;

const SESSION_ID = /^[A-Za-z0-9_-]+$/;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Every turn.completed event is summed. A field that any turn lacks, or reports
// as something other than a non-negative integer, is unknown for the whole
// session, because a partial sum would read as a smaller real total. A line
// that is not JSON (a truncated write, or stderr mixed into the log), a turn
// that started and never completed (a run still going, or cut off), and a
// failed turn (whose usage is not reported) make every token total unknown for
// the same reason.
export function summarizeCodexLog(text: string): CodexLogSummary {
  const totals: Record<TokenField, number | null> = {
    cumulativeInputTokens: 0,
    cumulativeCacheReadTokens: 0,
    cumulativeCacheWriteTokens: 0,
    cumulativeOutputTokens: 0,
    cumulativeReasoningTokens: 0,
  };
  let threadId: string | null = null;
  let turns = 0;
  let openTurns = 0;
  let unreadable = false;

  for (const line of text.replace(/^\uFEFF/, "").split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      unreadable = true;
      continue;
    }
    if (event === null || typeof event !== "object") continue;
    const { type } = event as { type?: unknown };
    if (type === "thread.started" && threadId === null) {
      const id = (event as { thread_id?: unknown }).thread_id;
      if (typeof id === "string" && SESSION_ID.test(id)) threadId = id;
      continue;
    }
    if (type === "turn.started") {
      openTurns++;
      continue;
    }
    if (type === "turn.failed") {
      unreadable = true;
      continue;
    }
    if (type !== "turn.completed") continue;
    turns++;
    if (openTurns > 0) openTurns--;
    const usage = (event as { usage?: unknown }).usage;
    for (const field of Object.keys(USAGE_FIELDS) as TokenField[]) {
      const value = usage !== null && typeof usage === "object"
        ? (usage as Record<string, unknown>)[USAGE_FIELDS[field]]
        : undefined;
      const current = totals[field];
      totals[field] = current !== null && isCount(value) ? current + value : null;
    }
  }

  const complete = !unreadable && turns > 0 && openTurns === 0;
  const known = (field: TokenField): number | null => (complete ? totals[field] : null);
  return {
    threadId,
    turns,
    cumulativeInputTokens: known("cumulativeInputTokens"),
    cumulativeCacheReadTokens: known("cumulativeCacheReadTokens"),
    cumulativeCacheWriteTokens: known("cumulativeCacheWriteTokens"),
    cumulativeOutputTokens: known("cumulativeOutputTokens"),
    cumulativeReasoningTokens: known("cumulativeReasoningTokens"),
  };
}
