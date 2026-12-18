import { describe, expect, test } from "bun:test";

// Temporary: proves on PR 320 that a failing test keeps the test check red while the
// JUnit report and provenance are still uploaded. Removed in the next commit.
describe("Deliberate red run for PR 320", () => {
  test("fails on purpose so the red-run report can be retrieved", () => {
    expect("red run").toBe("green run");
  });
});
