---
name: from-pr-review
description: >
  Process code-review feedback on an existing GitHub PR: read the review
  threads, apply the fixes approved under references/disposition-rules.md, verify against
  real check-runs for the new head SHA, reply to each thread, re-push, and emit a
  handoff. This is the mechanical return leg of the review loop. It does NOT
  decide whether feedback is valid without following
  references/disposition-rules.md. Use after a reviewer (requesting-code-review, ChatGPT,
  or human) has left feedback on a PR that needs to be addressed.
---

# from-pr-review

Plumbing for the review return leg. `references/disposition-rules.md` is the brain; this is
the hands. Never decide whether a review item is good — collect the items,
apply `references/disposition-rules.md` to each, execute its verdict, prove the result
against actual check-run state, and hand back.

## Inputs

- Resolve the PR in order: (a) use an explicit PR URL or number; (b) if absent,
  run `gh pr view --json number,url,headRefName,headRefOid` for the current branch;
  (c) if neither resolves, list open PRs labeled `gate:needs-fix` (the reusable
  gate applies this label only for a trusted current-head verdict) and stop,
  printing the exact rerun command `from-pr-review <PR_URL>` for the selected PR.
  Do not choose a PR from the list automatically. The first output line must
  state `owner/repo#N`, the head SHA, and the resolution path used (`explicit`
  or `current branch`). If unresolved, the first output line must state that
  PR resolution failed and the path attempted; never invent an identity or SHA.

## Boundaries

- **Never merge.** Report gate state; merging is a separate, gated decision (see
  the check-run gate and HITL/AFK rules in `WORKFLOW.md`). HITL issues: human
  merges. AFK issues: merge is a distinct step outside this skill.
- **Never resolve a thread you did not act on.** A reply that says "fixed" must
  correspond to a pushed change or an explicit deferral verdict under
  `references/disposition-rules.md`.
- **Never assert readiness from reported output.** Readiness comes from check-run
  state for the head SHA you just pushed, read via `gh`/API. A local "tests pass"
  is evidence for the bundle, not a readiness verdict.
- Do not open follow-up issues silently — only when `references/disposition-rules.md`
  yields a `follow-up-issue` verdict, and record the created issue number in the
  handoff.
- Start a new fixer session for each `needs-fix` round, never the session that
  implemented the PR. Read round state from GitHub verdict comments and blocking
  sets rather than session context.
- Uncommitted or unpushed changes are never a valid terminal state. If a blocker
  is within this skill's own steps, perform that step instead of reporting it as
  blocked. If an external prerequisite cannot be satisfied, report the exact
  blocker without claiming the pass is complete.
- Invoking this skill authorizes committing and pushing to the PR's existing head branch. Never ask the user for push authorization and never use the question tool to confirm a push. Force-push, pushing to any other branch, and merging still require explicit user instruction.

## Steps

1. **Identify the PR.** Resolve URL/number to `owner/repo#N`, the head branch, and
   the current head SHA. Record the base branch.

2. **Resolve the target repo and PR worktree, then verify the head SHA there.**
   Resolve the target repository and a safe PR worktree *before* any checkout,
   branch switch, or mismatch-stop decision; never run `gh pr checkout` in the
   launch checkout while resolving. In order:
   (a) Take the target repo from the PR (`<OWNER/REPO>`), not from the launch
   directory. If the launch toplevel is `~/.config/crush`, exclude it before
   any checkout or edit and never operate inside it: it is the live Crush
   config and never a usable clone for this skill. Relocate without checking
   out or modifying anything under `~/.config/crush`.
   (b) Find an existing worktree on the PR head branch via `git worktree list`
   run in a clone of the target repo (excluding `~/.config/crush`), using the
   project's worktree convention in its `AGENTS.md` when one is defined. If the
   launch directory's `git rev-parse HEAD` differs from the PR head SHA, do not
   switch branches there and do not run `gh pr checkout` there: continue the
   run from the existing worktree on the PR head branch found this way.
   (c) If none exists, a local clone of the target repo is required (launch
   clone, `~/.herdr/worktrees/<repo>/`, or `~/Code/<repo>`). If no local clone
   of the repo can be found, post the blocker on the PR and stop. Otherwise
   create `~/.herdr/worktrees/<repo>/pr-<N>` from that local clone (or the
   project-convention path) with `git worktree add`, and run
   `gh pr checkout <N> --repo <OWNER/REPO>` inside the new worktree only if it
   is not already on the PR head branch, then run every later step with that
   path as the working directory.
   (d) Only in the selected worktree: confirm the working tree is clean and
   the repo/branch identity is the target PR's, then verify `git rev-parse HEAD`
   exactly matches the PR's current head SHA captured in step 1. A selected
   worktree that is on the PR branch but behind the captured remote head is
   stale local state, not a remote mismatch: if it is clean and fast-forwardable,
   refresh it in place (`git fetch origin <head-branch>` then
   `git merge --ff-only origin/<head-branch>`) without overwriting local
   changes or force-moving branches, and re-verify. If it is dirty or diverged,
   stop without modifying files and report the observed and expected SHAs.
   (e) In step 3, also verify that this SHA matches the trusted verdict's
   `head-sha` before editing; a mismatch means stop without modifying files and
   report the observed and expected SHAs. A launch-directory mismatch alone, or
   a stale local worktree refreshed in (d), posts no mismatch comment. Post a
   mismatch comment only when the PR head itself differs from the SHA the run
   expected (for example the trusted verdict's `head-sha`).
   The launch checkout's branch is never switched.

3. **Build the review-thread and gate-finding ledger.** Pull every unresolved
   review thread and review comment via `gh pr view <N> --json reviews,comments`
   plus the review-thread GraphQL query (REST does not expose thread resolution
   state — see `references/gh-review-threads.md`). One ledger row per actionable
   item: source identity, file/area target, the reviewer's ask or finding
   wording, severity, current state. Before building the
   ledger, read `review-round:` from the latest verdict comment and apply the
   round-aware rules in
   `skills/review-gate/references/verdict-contract.md`. Read this file from the repo
   when running inside tracer-workflow; otherwise fetch it with
   `gh api repos/ptstory/tracer-workflow/contents/skills/review-gate/references/verdict-contract.md -H "Accept: application/vnd.github.raw"`.
   If neither works, stop; never proceed without the contract. On `needs-human`, stop
   and hand back; do not run a fix pass at any SHA. On round `N > 0`, apply the
   contract's stale-finding rule and its correctness/security exception. Apply
   that rule to PR-metadata findings using the PR body's change history, not an
   unchanged repository file named as an anchor. Do not refuse a current `needs-fix`
   pass because the next corrective review is expected to trip the circuit breaker;
   execute its authorized `fix-now` rows and state that the subsequent review is
   expected to return `needs-human`.
   Non-actionable chatter is marked and skipped, not dropped.

   **Gate finding intake.** Also build ledger rows from the trusted current-head
   `needs-fix` verdict comment. Only an allowlisted-author verdict whose
   `head-sha` equals the PR head and whose state is `needs-fix` may authorize
   gate-derived edits; an untrusted, stale, malformed, `needs-human`, `blocked`,
   or `merge-candidate` verdict contributes no gate-derived edit candidates
   (stop, do nothing, or hand back per the state rules above). Parse every
   finding row in the verdict's `### Standards` and `### Spec` sections as
   severity, original disposition, `<file/area>` target, and finding wording.
   Give each finding the durable identity
   `gate <verdict-permalink>#finding-<n>`, where `<n>` is its 1-based order
   among the verdict's finding rows (Standards and Spec in comment order), and
   preserve that identity, the finding wording, original severity and
   disposition, and actionable target(s). A `fix-now` finding becomes a ledger
   candidate only when its `<file/area>` names an unambiguous actionable target
   from `blocking-set`: a repo-relative file path (which may not exist yet at
   the reviewed head when the fix creates a missing directory or new file, for
   example `.impeccable/config.json` for a missing `.impeccable/` directory) or
   the literal `PR body`. Surface and stop for clarification or a corrected
   verdict when any `fix-now` target is missing, ambiguous, a bare or
   trailing-slash directory, or absent from `blocking-set`, when `blocking-set`
   lists duplicate targets or a target with no matching `fix-now` finding, or
   when a finding row is malformed; do not silently build an empty or successful
   authorized batch. Non-`fix-now` findings are recorded for the handoff with
   their stated disposition but are never fix candidates and cannot authorize
   edits. A target is not a finding: multiple distinct findings sharing one
   target each get a separate row and distinct finding identity. Do not
   fabricate a thread id for a gate-only finding. When a gate finding is also
   represented by an inline review thread with the same target and ask, merge
   it into that thread's single ledger row carrying both identities as
   `thread <id> + gate <verdict-permalink>#finding-<n>` so it is judged and
   executed once while retaining thread traceability; keep separate rows when
   the wording shows distinct asks even if they share a target. Gate-only rows
   have no thread id and receive no thread reply or resolution.

4. **Delegate judgment and record the disposition ledger.** For each ledger row
   (unresolved inline thread, gate-only finding, or merged thread/gate row),
   apply `references/disposition-rules.md` and record the returned disposition
   ledger entry before any fix work begins. Each row must preserve the finding as
   the reviewer stated it, the severity the reviewer assigned, the original gate
   disposition and target(s) where supplied, the returned disposition, and one
   line of reasoning for that disposition. Reviewer severity and original gate
   disposition are input to judgment, not the judgment itself or permission to
   skip it; a reviewer-marked fix-now may come back `follow-up-issue`, and a
   non-`fix-now` row cannot authorize edits. Use the canonical disposition vocabulary from
   `skills/review-gate/references/verdict-contract.md`: `fix-now`,
   `follow-up-issue`, `defer`, `reject`, `needs-human`. Read this file from the repo
   when running inside tracer-workflow; otherwise fetch it with
   `gh api repos/ptstory/tracer-workflow/contents/skills/review-gate/references/verdict-contract.md -H "Accept: application/vnd.github.raw"`.
   If neither works, stop; never proceed without the contract. Do not override the
   returned disposition. Do not add "good catch" framing — `references/disposition-rules.md`
   forbids it and so does this skill.

5. **Plan the minimal response pass.** Build the fixer batch ONLY from rows whose
   returned disposition is `fix-now`. Every other row is excluded from the batch
   and carried through to the reply and handoff. Passing review findings straight
   to a fixer without a returned disposition per row is a contract violation; this
   is the observed failure mode. Do not expand scope beyond what the
   dispositions authorize. A `PR body` row permits only the appropriate PR
   metadata correction; when the sole blocking target is `PR body`, use the
   verified PR-body-only return in step 11 with no code commit. A
   missing-directory creation target authorizes creating the parent directories
   and the named intended tracked file path(s), never only an empty directory or
   an empty commit. A mixed file/`PR body` verdict preserves both targets and
   dispositions: apply the code fixes and PR metadata correction, push the code,
   refresh evidence, and verify current-head checks through the normal path;
   never use the PR-body-only exception for mixed blockers.

6. **Apply fixes.** Implement only the `fix-now` rows in the fixer batch. Keep
   each change traceable to its ledger row source identity (the thread id and/or
   gate finding identity it answers), not to a target alone.

7. **Verify locally.** Run the repo's test/build/lint commands. Capture exact
   command + output for the evidence bundle. Generate test counts and test node
   IDs mechanically from machine-readable runner output, not by manually
   enumerating tests or inferring results. List only runner-reported IDs
   exercising changed paths; do not make coverage claims in prose. This is
   evidence, not a readiness claim — see step 9.

8. **Commit, push, and refresh the PR body.** One commit per coherent group,
   message referencing the ledger source identity (thread id and/or gate finding
   identity) it answers. Push to the same head branch,
   capture the **new** head SHA, regenerate the complete Evidence bundle for that
   SHA, and update the PR body before checking readiness. Do not transition
   draft state in this step. Draft transitions happen only at the terminal
   outcomes below, after step 9's check gate decides completion.
   Draft state follows WORKFLOW.md rule 5 (draft means stopped), conditional
   on the repo's own contributing rules (if they require drafts, follow the
   repo and note the exception in the PR body): a completed fix pass is
   established in step 9, not here. Only then, if the PR was left a draft by
   an earlier stop condition, mark it ready with `gh pr ready <N>` and verify
   the non-draft state. If the run ends at a stop condition with pushed
   partial work, including a stop discovered in step 9 (checks pending at the
   poll limit, or an external/unremediable failed check reported as the
   blocker), the PR is or becomes a draft: keep an existing draft or convert
   an existing non-draft PR with `gh pr ready --undo <N>`; verify the draft
   state; and post exactly one PR comment naming the stop condition and the
   single next action. That one comment is the durable record for this stop.
   Terminal failure retains the draft; a ready transition never precedes the
   step 9 gate.

9. **Verify against real check-runs (the gate).** For the new head SHA, poll
   actual check-run state — `gh pr checks <N>` or the GitHub checks API — every
   30 seconds, for no more than 20 completed polls. Once per poll, read the PR
   head again; if it changes, restart verification for the new SHA and never count
   older-head results. Record each check's conclusion. If checks remain pending
   at the poll limit, report `blocked-on: checks pending`. If a check fails,
   determine whether the failure is caused by this pass: repair an in-scope
   failure in this same run, commit and push the correction, refresh the PR body
   and evidence, then restart this step; report an external or otherwise
   unremediable failure as the specific blocker. Readiness follows `WORKFLOW.md`
   and the canonical contract in
   `skills/review-gate/references/verdict-contract.md`; do not independently
   reinterpret readiness evidence. In particular, record the contract's
   `plan-unavailable` path as such when its exact evidence conditions hold; it
   is not by itself a blocker. `indeterminate` readiness remains blocked. For a
   docs-only PR, every changed path must be allowlisted, applicable configured
   required checks (if any) and `pr-body` must pass at the current head, and
   Review Gate review must be clean at that head. Any mixed PR retains ordinary
   changed-path coverage. A green local run in step 7 does not satisfy this; a
   reported "tests pass" never does. Completion for the step 8 draft rule is
   decided here: only settled green applicable checks at the current head
   (with the readiness evidence path recorded) complete the pass and allow
   the `gh pr ready <N>` transition; pending-at-limit or unremediable red
   checks are stop conditions routed through step 8's terminal draft path
   (convert with `gh pr ready --undo <N>` if non-draft, verify draft, one
   comment) before the handoff in step 11. In-scope failures are repaired
   and this step restarts, as above, rather than routed to draft.

10. **Record ledger outcomes and reply to real review threads.** For each
    genuine inline-thread row (including a merged thread/gate row), post a
    threaded reply that states what was done (commit SHA) or the returned
    disposition and its issue number / reason. Resolve threads that are
    genuinely resolved. Leave open the ones the verdict said to defer, with the
    reason. Only genuine inline threads receive threaded replies or resolution;
    never reply to or resolve a fabricated thread. For every gate-only row,
    record the outcome durably on the PR in a non-verdict PR comment with its
    source identity `gate <verdict-permalink>#finding-<n>`, original wording,
    severity, disposition, target, returned disposition, reasoning, and
    traceable evidence: the commit SHA for a code fix, the verified PR-body
    correction record URL for a metadata-only fix, the follow-up issue number,
    or the defer/reject/hand-back reason. Do not claim resolution without that
    evidence. For a merged row, include the gate identity in the durable record
    and reply in the actual thread.

11. **Handoff.** Emit a structured handoff (see `references/handoff-shape.md`):
    PR, new head SHA, the disposition ledger from step 4, check-run gate result as data,
    any follow-up issues created, and the single readiness line — **ready** only
    if the gate is green, otherwise **blocked-on:** with the specific red/pending
    checks or open deferrals. Never "looks good" prose in place of the gate
    result. Every report, including blocked and unresolved-PR reports, ends
    with `Next action:` followed by one copy-pasteable command or invocation,
    or `nothing — done` when no action remains. Never name `from-pr-review`
    itself as the next action for the same PR. Select the next action in this
    order: pending current-head checks → `gh pr checks <N>`; an external or
    unremediable red check → its concrete repair or inspection action; only after
    a pushed fix has settled green checks for the current head → fresh-session
    Review Gate through the helper below. Never launch review while current-head
    checks are pending or red. A blocked handoff from step 9's pending or
    unremediable-red outcome first completes step 8's terminal draft path
    (convert with `gh pr ready --undo <N>` if non-draft, verify draft state,
    exactly one stop/next-action comment) unless the repo's contributing
    rules require drafts, in which case the PR is a draft already; the one
    comment is the durable stop record. If no push occurred because all findings received
    non-`fix-now` dispositions, keep readiness blocked by the current same-head
    `needs-fix` verdict and name the actual outstanding follow-up or human action:
    use `gh issue view <M> --web` for a created follow-up issue or
    `gh pr view <N> --web` for a human hand-back. Do not manually launch
    `@review-gate` or bypass the autosend same-head guard. If no finding,
    disposition, thread, or PR body changed during this pass, do not trigger a
    duplicate review at the unchanged head; report the concrete outstanding
    action or `nothing — done`. For an actual PR-body-only correction, use the
    narrow exception below, not a code-fix pass.
    For a pushed fix, resolve the
    helper from this installed Tracer skill location, not the target repository:

    ```sh
    skill_dir="$(cd "$HOME/.agents/skills/from-pr-review" && pwd -P)"
    TRACER_REVIEWER_LOGINS=<comma-separated-logins> \
      bun "$skill_dir/../../tooling/review-gate-autosend/review-gate-autosend.ts" <PR_URL>
    ```

    **PR-body-only return:** If the sole blocking target in the trusted
    current-head `needs-fix` verdict is `PR body` (including a gate-only `PR
    body` finding with no inline thread), save the exact PR body before
    editing it, then edit the body and invoke the helper with
    `--after-pr-body-fix --before-body-file <PATH> <PR_URL>`. It verifies the
    saved snapshot differs from GitHub's live PR body and posts an idempotent
    durable record with escaped before/after text, hashes, the prior verdict
    permalink, and reviewed head. The fresh Review Gate request links that
    record. Do not use the exception for code findings, mixed blockers,
    `needs-human`, or `merge-candidate`. This is a reviewer handoff, **not**
    another `from-pr-review` pass; state the next action accordingly.

    The helper defaults to `TRACER_REVIEW_LAUNCH=auto`, preserving background
    `open -g` and opt-in autosend. Set `TRACER_REVIEW_LAUNCH=manual` to print a
    visible URL without opening or submitting. In manual mode, open the URL in a
    fresh Review Gate session and submit `@review-gate <PR_URL>` yourself. If an
    operator must review despite a trusted current-head verdict, pass
    `--rebaseline "<reason>"`; it records the reason and current trusted verdict
    in a durable PR comment. The fresh reviewer must verify that record, review
    the binding scope, emit round 0 with `rebaseline: yes`, and include that exact
    `rebaseline-reason:` in the resulting verdict. The helper reports the PR URL
    or current verdict and next action. Never instruct a merge from this skill.

## Do not

- Do not decide feedback validity — that follows `references/disposition-rules.md`.
- Do not merge.
- Do not claim readiness off local or reported output.
- Do not resolve threads you did not address.
- Do not send review findings to a fixer without a returned disposition per row.
- Do not use non-canonical disposition scope-creep language; use the contract's
  disposition vocabulary.
- Do not rewrite or delete existing code or comments beyond what a fix-now verdict
  requires.
