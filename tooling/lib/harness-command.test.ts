import { describe, expect, test } from "bun:test";

import { DEFAULT_HARNESS_COMMAND, HARNESS_COMMAND_ENV, parseHarnessCommand } from "./harness-command";

describe("harness command configuration", () => {
  test("defaults to codex exec when RG_HARNESS_COMMAND is unset", () => {
    expect(HARNESS_COMMAND_ENV).toBe("RG_HARNESS_COMMAND");
    expect(DEFAULT_HARNESS_COMMAND).toEqual(["codex", "exec"]);
    expect(parseHarnessCommand(undefined)).toEqual({
      ok: true,
      command: { executable: "codex", args: ["exec"] },
    });
  });

  test("parses a custom executable and args JSON array", () => {
    expect(parseHarnessCommand('["/opt/tools/harness","run","--model","x"]')).toEqual({
      ok: true,
      command: { executable: "/opt/tools/harness", args: ["run", "--model", "x"] },
    });
  });

  test.each([
    ["empty string", "", "non-empty JSON array"],
    ["malformed JSON", "codex exec", "JSON"],
    ["object", '{"executable":"codex"}', "JSON array"],
    ["empty array", "[]", "non-empty JSON array"],
    ["non-string entry", '["codex", 1]', "non-empty strings"],
    ["blank entry", '["codex", "  "]', "non-empty strings"],
  ])("fails closed on %s", (_label, raw, message) => {
    const result = parseHarnessCommand(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(message);
  });
});
