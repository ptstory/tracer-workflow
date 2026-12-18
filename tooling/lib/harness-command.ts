export const HARNESS_COMMAND_ENV = "RG_HARNESS_COMMAND";
export const DEFAULT_HARNESS_COMMAND = ["codex", "exec"] as const;

export type HarnessCommand = {
  executable: string;
  args: string[];
};

export type ParsedHarnessCommand =
  | { ok: true; command: HarnessCommand }
  | { ok: false; error: string };

export function parseHarnessCommand(raw: string | undefined): ParsedHarnessCommand {
  if (raw === undefined) {
    return {
      ok: true,
      command: {
        executable: DEFAULT_HARNESS_COMMAND[0],
        args: DEFAULT_HARNESS_COMMAND.slice(1),
      },
    };
  }

  if (raw.trim() === "") {
    return { ok: false, error: `${HARNESS_COMMAND_ENV} must be a non-empty JSON array of strings` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `${HARNESS_COMMAND_ENV} must be a valid JSON array of strings: ${(error as Error).message}`,
    };
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: `${HARNESS_COMMAND_ENV} must be a non-empty JSON array of non-empty strings` };
  }

  if (parsed.some((part) => typeof part !== "string" || part.trim() === "")) {
    return { ok: false, error: `${HARNESS_COMMAND_ENV} must be a non-empty JSON array of non-empty strings` };
  }

  const tokens = parsed as string[];
  return {
    ok: true,
    command: {
      executable: tokens[0],
      args: tokens.slice(1),
    },
  };
}
