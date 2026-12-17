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
const dispositionRules = readFileSync(
  resolve(import.meta.dir, "../skills/from-pr-review/references/disposition-rules.md"),
  "utf8",
);

describe("from-pr-review return contract", () => {
  test("checks out only the resolved PR head and trusted verdict SHA", () => {
    expect(skill).toMatch(/gh pr checkout <N> --repo <OWNER\/REPO>/);
    expect(skill).toMatch(/git rev-parse HEAD/);
    expect(skill).toMatch(/matches the trusted verdict's\s+`head-sha` before editing/);
  });

  test("relocates to the PR worktree instead of stopping on a launch-directory mismatch", () => {
    // One ordered procedure: resolution (a)-(c) precedes any checkout, and the
    // only executable checkout is inside the newly created worktree.
    const step2 = skill.slice(skill.indexOf("Resolve the target repo"), skill.indexOf("\n3. **Build"));
    expect(step2.length).toBeGreaterThan(0);
    expect(step2).toMatch(/If the launch toplevel is `~\/\.config\/crush`, exclude it before\s+any checkout or edit and never operate inside it[\s\S]*?without checking\s+out or modifying anything under `~\/\.config\/crush`/);
    expect(step2).toMatch(/Find an existing worktree on the PR head branch via `git worktree list`[\s\S]*?If the\s+launch directory's `git rev-parse HEAD` differs from the PR head SHA, do not\s+switch branches there and do not run `gh pr checkout` there: continue the\s+run from the existing worktree on the PR head branch/);
    expect(step2).toMatch(/If none exists[\s\S]*?If no local clone\s+of the repo can be found, post the blocker on the PR and stop[\s\S]*?create `~\/\.herdr\/worktrees\/<repo>\/pr-<N>` from that local clone[\s\S]*?run\s+`gh pr checkout <N> --repo <OWNER\/REPO>` inside the new worktree only if it\s+is not already on the PR head branch, then run every\s+later step with that\s+path as the working directory/);
    // Stale local worktree is refreshed in place; dirty/diverged stops.
    expect(step2).toMatch(/stale local state, not a remote mismatch: if it is clean and fast-forwardable,\s+refresh it in place \(`git fetch origin <head-branch>` then\s+`git merge --ff-only origin\/<head-branch>`\) without overwriting local\s+changes or force-moving branches, and re-verify\. If it is dirty or diverged,\s+stop without modifying files/);
    expect(step2).toMatch(/A launch-directory mismatch alone, or\s+a stale local worktree refreshed in \(d\), posts no mismatch comment\. Post a\s+mismatch comment only\s+when the PR head itself differs from the SHA the run\s+expected/);
    expect(step2).toMatch(/The launch checkout's branch is never switched/);
    // Ordering guard: protected-config exclusion and worktree resolution come
    // before the sole executable checkout; no unscoped fallback precedes them.
    const configAt = step2.indexOf("exclude it before");
    const listAt = step2.indexOf("git worktree list");
    const checkoutAt = step2.indexOf("gh pr checkout <N> --repo");
    expect(configAt).toBeGreaterThan(-1);
    expect(listAt).toBeGreaterThan(configAt);
    expect(checkoutAt).toBeGreaterThan(listAt);
    // The old stop-on-mismatch checkout sequence must not survive anywhere in
    // step 2 ahead of relocation (the appended-paragraph failure mode).
    expect(step2).not.toMatch(/PR branch is not\s+checked out, run `gh pr checkout/);
    expect(skill).not.toMatch(/default to a worktree, not a raw checkout[\s\S]{0,400}run `gh pr checkout <N> --repo <OWNER\/REPO>`/);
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

  test("documents the one ledger-cell escape the parser and matcher use", () => {
    expect(handoff).toMatch(/write a literal `\|` inside any ledger cell as `\\\|` and a literal\s+`\\` as `\\\\`/);
    expect(handoff).toContain("formatDispositionLedgerRow");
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

  test("a completed pass readies a stop-created draft only after the check gate; a stop condition converts to draft", () => {
    expect(skill).toMatch(/Draft state follows\s+WORKFLOW\.md rule 5 \(draft means stopped\)/);
    expect(skill).toMatch(/conditional\s+on the repo's own contributing rules \(if they require drafts, follow the\s+repo and note the exception in the PR body\)/);
    expect(skill).toMatch(/Do not transition\s+draft state in this step/);
    expect(skill).toMatch(/a completed fix pass is\s+established in step 9, not here\. Only then, if the PR was left a draft by\s+an earlier stop condition, mark it ready with `gh pr ready <N>` and verify\s+the non-draft state/);
    expect(skill).toMatch(/if the run ends at a stop condition with pushed\s+partial work, including a stop discovered in step 9 \(checks pending at the\s+poll limit, or an external\/unremediable failed check reported as the\s+blocker\), the PR is or becomes a draft: keep an existing draft or convert\s+an existing non-draft PR with `gh pr ready --undo <N>`; verify the draft\s+state; and post exactly one PR comment names the stop condition and the\s+single next action|and post exactly one PR comment naming the stop condition and the\s+single next action/);
    expect(skill).toMatch(/Terminal failure retains the draft; a ready transition never precedes the\s+step 9 gate/);
    expect(skill).toMatch(/Completion for the step 8 draft rule is\s+decided here: only settled green applicable checks at the current head\s+\(with the readiness evidence path recorded\) complete the pass and allow\s+the `gh pr ready <N>` transition/);
    expect(skill).toMatch(/pending-at-limit or unremediable red\s+checks are stop conditions routed through step 8's terminal draft path\s+\(convert with `gh pr ready --undo <N>` if non-draft, verify draft, one\s+comment\)/);
    expect(skill).toMatch(/A blocked handoff from step 9's pending or\s+unremediable-red outcome first completes step 8's terminal draft path\s+\(convert with `gh pr ready --undo <N>` if non-draft, verify draft state,\s+exactly one stop\/next-action comment\)/);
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

  test("consumes trusted gate findings into actionable ledger rows without fabricated threads", () => {
    const normalizedSkill = skill.replace(/\s+/g, " ");
    expect(normalizedSkill).toContain("trusted current-head `needs-fix` verdict comment");
    expect(normalizedSkill).toContain("untrusted, stale, malformed, `needs-human`, `blocked`, or `merge-candidate` verdict contributes no gate-derived edit candidates");
    expect(normalizedSkill).toContain("Parse every finding row in the verdict's `### Standards` and `### Spec` sections");
    expect(normalizedSkill).toContain("`gate <verdict-permalink>#finding-<n>`");
    expect(normalizedSkill).toContain("A `fix-now` finding becomes a ledger candidate only when its `<file/area>` names an unambiguous actionable target from `blocking-set`");
    expect(normalizedSkill).toContain("a repo-relative file path (which may not exist yet at the reviewed head when the fix creates a missing directory or new file, for example `.impeccable/config.json` for a missing `.impeccable/` directory) or the literal `PR body`");
    expect(normalizedSkill).toContain("Surface and stop for clarification or a corrected verdict when any `fix-now` target is missing, ambiguous, a bare or trailing-slash directory, or absent from `blocking-set`");
    expect(normalizedSkill).toContain("do not silently build an empty or successful authorized batch");
    expect(normalizedSkill).toContain("Non-`fix-now` findings are recorded for the handoff with their stated disposition but are never fix candidates and cannot authorize edits");
    expect(normalizedSkill).toContain("multiple distinct findings sharing one target each get a separate row and distinct finding identity");
    expect(normalizedSkill).toContain("When a gate finding is also represented by an inline review thread with the same target and ask, merge it into that thread's single ledger row carrying both identities as `thread <id> + gate <verdict-permalink>#finding-<n>` so it is judged and executed once while retaining thread traceability");
    expect(normalizedSkill).toContain("Gate-only rows have no thread id and receive no thread reply or resolution");
    expect(normalizedSkill).toContain("never reply to or resolve a fabricated thread");
    expect(normalizedSkill).toContain("For every gate-only row, record the outcome durably on the PR in a non-verdict PR comment");
    expect(normalizedSkill).toContain("include the gate identity in the durable record and reply in the actual thread");
    expect(normalizedSkill).toContain("A missing-directory creation target authorizes creating the parent directories and the named intended tracked file path(s), never only an empty directory or an empty commit");
    expect(normalizedSkill).toContain("A mixed file/`PR body` verdict preserves both targets and dispositions: apply the code fixes and PR metadata correction, push the code, refresh evidence, and verify current-head checks through the normal path; never use the PR-body-only exception for mixed blockers");
    expect(normalizedSkill).toContain("If the sole blocking target in the trusted current-head `needs-fix` verdict is `PR body` (including a gate-only `PR body` finding with no inline thread)");
    expect(normalizedSkill).toContain("original gate disposition and target(s)");
    expect(normalizedSkill).toContain("Keep each change traceable to its ledger row source identity (the thread id and/or gate finding identity it answers), not to a target alone");
    expect(dispositionRules.replace(/\s+/g, " ")).toContain("A gate finding's original disposition, severity, and target(s) are input to this judgment, not permission to skip it");
    expect(dispositionRules.replace(/\s+/g, " ")).toContain("For gate-only rows, record that same evidence durably on the PR under the row's gate finding identity; only genuine inline threads receive replies or resolution");
  });

  test("records gate-only, PR-body, and merged source identities in the durable handoff", () => {
    const normalizedHandoff = handoff.replace(/\s+/g, " ");
    expect(normalizedHandoff).toContain("Ledger source identities");
    expect(normalizedHandoff).toContain("`gate <verdict-permalink>#finding-<n>` for a gate-only finding");
    expect(normalizedHandoff).toContain("`thread <id> + gate <verdict-permalink>#finding-<n>` when one finding maps to both");
    expect(normalizedHandoff).toContain("Never fabricate a thread id");
    expect(normalizedHandoff).toContain("`done: PR body <verified correction record URL>` records the existing verified same-head correction evidence without a code commit");
    expect(handoff).toContain("### Gate-only finding with no inline thread");
    expect(handoff).toContain("### Missing-directory creation target");
    expect(handoff).toContain("### PR-body-only gate finding");
    expect(handoff).toContain("### Overlapping thread and gate finding");
  });
});
