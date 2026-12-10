import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const skill = readFileSync(resolve(import.meta.dir, "../skills/from-pr-review/SKILL.md"), "utf8");
const handoff = readFileSync(
  resolve(import.meta.dir, "../skills/from-pr-review/references/handoff-shape.md"),
  "utf8",
);
const verdictContract = readFileSync(
  resolve(import.meta.dir, "../skills/review-gate/references/verdict-contract.md"),
  "utf8",
);

describe("from-pr-review return contract", () => {
  test("checks out only the resolved PR head and trusted verdict SHA", () => {
    expect(skill).toMatch(/gh pr checkout <N> --repo <OWNER\/REPO>/);
    expect(skill).toMatch(/git rev-parse HEAD/);
    expect(skill).toMatch(/matches the trusted verdict's `head-sha` before editing/);
  });

  test("runs the authorized fix pass even when the next corrective round reaches the breaker", () => {
    expect(skill).toMatch(/Do not refuse a current `needs-fix`\s+pass because the next corrective review is expected to trip the circuit breaker;\s+execute its authorized `fix-now` rows and state that the subsequent review is\s+expected to return `needs-human`/);
  });

  test("routes no-push dispositions to an outstanding action and preserves the no-change guard", () => {
    expect(skill).toMatch(/no push occurred because all findings received\s+non-`fix-now` dispositions[\s\S]*?keep readiness blocked by the current same-head\s+`needs-fix` verdict/);
    expect(skill).toMatch(/Do not manually launch\s+`@review-gate` or bypass the autosend same-head guard/);
    expect(skill).toMatch(/`gh issue view <M> --web`[\s\S]*?`gh pr view <N> --web`/);
    expect(skill).toMatch(/Never name `from-pr-review`[\s\S]*?as the next action for the same PR/);
    expect(skill).toContain("no finding,");
    expect(skill).toContain("duplicate review at the unchanged head");
    expect(handoff).toMatch(/Next action: <one fresh-session invocation or `nothing — done`>/);
    expect(handoff).toMatch(/If no push occurred because findings received non-`fix-now` dispositions[\s\S]*?same-head `needs-fix` verdict remains current[\s\S]*?Do not\s+manually launch `@review-gate` or bypass the autosend same-head guard[\s\S]*?actual outstanding follow-up issue[\s\S]*?human hand-back/);
    expect(handoff).toMatch(/### No push after disposition[\s\S]*?Next action: gh issue view 123 --web/);
    expect(handoff).toMatch(/### No push and no new PR state[\s\S]*?Next action: nothing — done/);
  });

  test("waits for settled current-head CI and gives check actions precedence over review", () => {
    expect(skill).toMatch(/every\s+30 seconds, for no more than 20 completed polls/);
    expect(skill).toMatch(/If checks remain pending\s+at the poll limit, report `blocked-on: checks pending`/);
    expect(skill).toMatch(/repair an in-scope\s+failure in this same run[\s\S]*?restart this step/);
    expect(skill).toMatch(/Once per poll, read the PR\s+head again[\s\S]*?restart verification for the new SHA/);
    expect(skill).toMatch(/pending current-head checks → `gh pr checks <N>`[\s\S]*?external or\s+unremediable red check → its concrete repair or inspection action[\s\S]*?only after\s+a pushed fix has settled green checks for the current head/);
    expect(handoff).toMatch(/checks never settle \(still pending after the poll budget\)[\s\S]*?`blocked-on: checks pending`/);
    expect(handoff).toMatch(/Choose `Next action` in this order: pending current-head checks[\s\S]*?`gh pr checks <N>`[\s\S]*?Never launch Review\s+Gate while current-head checks are pending or red/);
    expect(handoff).toMatch(/### Checks still pending after poll budget[\s\S]*?Next action: gh pr checks 123/);
    expect(handoff).toMatch(/### External red check[\s\S]*?Next action: gh run view 123 --log-failed/);
    expect(handoff).toMatch(/### Pushed fix with settled green checks[\s\S]*?Next action: review-gate-autosend <PR_URL>/);
  });

  test("a completed pass readies a stop-created draft; a stop condition keeps the draft", () => {
    expect(skill).toMatch(/Draft state follows\s+WORKFLOW\.md rule 5 \(draft means stopped\)/);
    expect(skill).toMatch(/if the fix pass completes, a PR\s+left as a draft by an earlier stop condition is marked ready with\s+`gh pr ready <N>`/);
    expect(skill).toMatch(/if the run ends at a stop condition with pushed partial\s+work, the PR is or stays a draft and exactly one PR comment names the stop\s+condition and the single next action/);
  });

  test("uses canonical readiness semantics and tracks metadata findings in body history", () => {
    expect(skill).toMatch(/PR-metadata findings using the PR body's change history/);
    expect(skill).toMatch(/canonical contract in\s+`skills\/review-gate\/references\/verdict-contract\.md`/);
    expect(skill).toMatch(/`plan-unavailable` path[\s\S]*?not by itself a blocker/);
    expect(skill).toMatch(/`indeterminate` readiness remains blocked/);
    expect(handoff).toMatch(/Readiness evidence path: <available\|plan-unavailable\|indeterminate>/);
    expect(handoff).toMatch(/`plan-unavailable` is not by itself a blocker/);
    expect(handoff).toMatch(/`indeterminate` readiness is blocked/);
    expect(handoff).toMatch(/### Plan unavailable, canonical no-required-check path[\s\S]*?Readiness evidence path: plan-unavailable[\s\S]*?Readiness: ready/);
    expect(handoff).toMatch(/### PR-body finding history[\s\S]*?evaluate the changed PR-body text, not stale based on the unchanged README\.md anchor/);
    expect(verdictContract).toMatch(/Record the readiness evidence path in the Review Record as `available`, `plan-unavailable`, or `indeterminate`/);
    expect(verdictContract).toMatch(/HTTP 403 with the exact body message[\s\S]*?records `plan-unavailable`/);
  });
});
