---
name: from-issue
description: >
  Execution stage for a ready-for-agent issue: consume the validated execution
  input plus the current worktree state, implement the smallest safe slice, and
  stop at PR + evidence bundle or one of the explicitly allowed blocker/failure
  outcomes. Downstream review, check-run, and merge stay in subordinate stages.
  Never mint a second implementation handoff for the same issue.
---

# from-issue

`from-issue` is the execution stage, not triage. It consumes one validated,
action-ready input and the current worktree state, then either finishes the
slice or stops on a genuine blocker. Chat memory is not required; the validated
artifact is the execution input.

## Inputs

- A GitHub issue URL or number plus its durable `ready-for-agent` brief.
- A `ready-for-agent` GitHub issue body with explicit `Goal` and `Acceptance criteria` is valid execution input on its own, even without `Files` or `Verification` sections. Derive files from the repository, and derive verification from repository `AGENTS.md` / `README` / CI required checks. Block only when the goal or acceptance criteria are missing, contradictory, or depend on an undecided product choice; name the exact missing item in the blocker.
- A validated complete pasted implementation handoff for that issue.
- A validated pasted durable agent brief.
- Validate a pasted handoff by matching a bounded shape such as `Issue #N
  handoff` plus explicit `Goal`, `Files`, `Constraints`, `Acceptance
  criteria`, and `Verification` sections (or an equivalent durable brief with
  the same responsibilities); otherwise treat it as an incomplete contract and
  stop only as an explicit blocker.
- A local repo checkout or worktree that belongs to the issue.

## Dirty checkout

- If the primary checkout is dirty and isolation is required, create or reuse
  the dedicated issue branch/worktree and continue execution there.
- If the dirty state belongs to the current issue and is safe, continue in
  place.
- If the dirty state is unrelated or unsafe, stop and emit a blocker handoff
  only.
- Before any implementation edit, fetch and prune the remote, resolve the
  repository's actual default branch (not a hard-coded `main`), and create or
  resume the dedicated issue branch from the current remote base. Never commit
  directly on the default branch.
- Refuse to start with dirty tracked changes unless the run is explicitly
  allowed to continue an authorized issue-branch continuation. Unrelated or
  unsafe tracked dirtiness stops with an actionable explanation and no reset,
  stash, clean, or other destructive cleanup.
- Untracked tool, cache, or agent directories stay untracked; stage explicit
  file paths only (never `git add -A`, `.`, or a directory) so they are not
  included in commits or represented as changed PR files.
- Use argument-based Git invocation (argument arrays, no shell-composed command
  strings containing repository paths, branch names, or issue data).

## Contract

- Invoking this skill authorizes committing and pushing to the issue's own branch and creating or updating its PR (ready for review on normal completion, draft only at a stop condition). Never ask for commit or push authorization and never use the question tool to confirm it. Force-push, pushing to any other branch, and merging still require explicit user instruction.
- Draft state follows WORKFLOW.md rule 5 (draft means stopped): a normally completed run opens the PR ready for review, never as a draft; a run ending at a stop condition with pushed partial work leaves the PR a draft plus one PR comment naming the stop condition and the single next action. If the target repo's contributing rules require drafts, follow the repo and note it in the PR body.
- Resume the existing issue/worktree if it already exists.
- Before implementation, fetch and prune the remote and resolve the actual
  repository default branch from remote metadata. Create or resume the issue
  branch from the current remote base before the first tracked edit; never
  commit directly on the default branch. When present, run
  `tooling/from-issue-preflight/from-issue-preflight.ts` with argument-based
  Git invocation instead of shell-composed Git commands containing repository
  paths, branch names, or issue data.
- Generate the PR body and evidence bundle from the final branch state and the
  final PR diff. After any rebase, conflict resolution, amend, or other history
  rewrite, regenerate both from the settled final diff; the changed-file list
  must match the actual final PR diff, never pre-rebase or pre-conflict state
  or a locally inferred list. Keep unrelated untracked tool, cache, or agent
  directories out of commits and PR evidence.
- Treat a validated issue brief, pasted implementation handoff, or pasted
  durable agent brief as valid execution input; do not require chat memory.
- For GitHub issues, load the body and comments with `gh issue view <n> --comments`.
  Treat an `## Agent Brief` comment as the durable brief when present, and apply
  later owner decision comments to it. The issue body may itself serve as the
  brief when it contains the complete execution contract; do not block for a
  missing `Agent Brief` heading.
- Treat a `## Settled facts` section in the issue as verified facts with stated
  sources. Do not re-verify them unless repository evidence contradicts them.
- A reference to another open or HITL issue is not a blocker when the brief
  provides a default, marks the decision out of scope, or a later owner comment
  records the decision. A genuinely missing required decision with no default
  may block execution.
- Once action-ready input is accepted, any nested `using-superpowers`,
  brainstorming, or planning step is a subordinate subroutine and must return
  control to execution.
- An ordinary `Approve this direction` / design-approval checkpoint does not
  end the run unless it explicitly names a concrete unresolved blocker that is
  absent from the issue or brief.
- Multi-file scope, UI impact, a desire for planning, or a nested skill's
  default approval checkpoint are not blockers by themselves.
- Missing dependencies, generated files, local services, or web-fetch 404s on
  private repositories are recoverable environment gaps, not blockers. Run the
  documented repository setup and repair the local environment before considering
  a blocker.
- A handoff-only result is allowed only for genuine blockers or verified failures that cannot be recovered in the current worktree.
- Do not emit another implementation handoff for the same issue; update or
  resume the existing stage instead.
- The terminal completion result is one of four outcomes:
  - PR opened with a closing issue reference plus an evidence bundle.
  - Existing PR/worktree resumed and advanced.
  - Explicit durable blocker naming the exact missing prerequisite or decision.
  - Verified failure with the exact recovery state persisted.
- Treat `review-gate` and `from-pr-review` as
  subordinate judgment/review stages; do not flatten them into `from-issue`.

## Steps

1. Load the issue and any existing branch/worktree for that issue.
2. Validate the input artifact if it was pasted, then resume the same
   issue/worktree when present; do not recreate the handoff or branch.
3. Before any implementation edit, fetch and prune the remote and resolve the
   repository's actual default branch from remote metadata rather than
   assuming `main`. Inspect checkout/worktree cleanliness and classify tracked
   dirtiness versus untracked files explicitly. When
   `tooling/from-issue-preflight` is available, use its `preflight` CLI (or
   apply the same invariants with argument-based Git invocation); never use
   shell-composed Git commands containing repository paths, branch names, or
   issue data.
4. Refuse to start with dirty tracked changes unless the run is explicitly
   allowed as an authorized continuation of this issue branch; otherwise stop
   with an actionable explanation without reset, stash, clean, or destructive
   cleanup. If the primary checkout is dirty and isolation is required, create
   or reuse the dedicated issue branch/worktree and continue execution there.
   Create or resume the issue branch from the current remote base before the
   first tracked edit; never commit directly on the default branch. Untracked
   tool, cache, or agent directories stay untracked and must not be staged or
   included in commits or PR evidence.
5. Run repository-documented setup before implementation: dependency installation
   and any applicable local-service, migration, or browser setup documented in
   `AGENTS.md`, `README.md`, or `.agents/repo-context.md`. Repair missing local
   prerequisites rather than treating them as blockers.
6. Read the full issue body, all issue comments, and every repository file named
   by the issue before editing. At the Plan checkpoint, determine whether the
   scope fits one PR, map every acceptance criterion to a concrete change, and
   identify any source research the implementation would require.
   - If the issue itself reports a defect, regression, or failing test, load
     `diagnosing-bugs` and complete Phase 1 before writing code. Include the
     named Phase 1 command and its observed red output for the reported symptom
     in the plan comment.
   - If the work needs more than one PR, any acceptance criterion cannot be
     mapped to a concrete change, or implementation requires reading source
     outside this repository not already covered by the issue's Context or
     Settled facts, stop before implementation and make no commits. Post a split
     proposal using the repository issue standard, with independently mergeable
     slices, missing decisions or research, and prerequisite relationships.
   - Otherwise, post one issue comment listing the files to change and mapping
     each acceptance criterion to a concrete change. Do not write code or make
     the first commit until the plan comment is posted.
7. Implement the smallest safe slice.
8. Verify locally. If a local check fails and its output does not itself state
   the cause, load `diagnosing-bugs` and complete Phase 1 before the next edit.
   Do not rerun a failing check without a code change in between. Loop or stress-
   run reproductions only for non-deterministic failures; this advice never
   overrides the verify-budget hook. When the budget denies, stop per step 12.
   Obtain test counts and test node IDs from machine-readable
   runner output (for example Vitest JSON reporter output or Playwright `--list`),
   not by manually enumerating tests or inferring results. Include only runner-
   reported IDs exercising changed paths; never write coverage claims in prose.
9. In the PR body's Evidence section, copy the SHA from the brief's
   `written-against` line into `Brief written against`, or use `none recorded`
   if the brief has no recorded SHA. If a SHA is recorded, compare the files
   named in the brief against the live default branch since that SHA and list
   any that changed there under Evidence; do not treat this as a parser or
   automatic blocker. If none changed, state that explicitly. Generate test
   counts and node IDs mechanically from runner output; do not author coverage
   claims in prose.
10. Commit explicit file paths only, push the implementation, capture the new
   head SHA, regenerate the complete Evidence bundle (including the
   changed-file list derived from the final PR diff) for that SHA, and update
   the PR body before checking readiness. If a rebase, conflict resolution,
   amend, or other history rewrite happens, regenerate the PR body and evidence
   bundle after the final diff is settled so the changed-file list matches the
   final PR diff rather than pre-rebase or pre-conflict state. Create or update
   the PR with the closing issue reference. Draft
   state follows WORKFLOW.md rule 5, conditional on the repo's own contributing
   rules: unless those rules require drafts (then follow the repo and note the
   exception in the PR body), a normally completed run opens the PR ready for
   review (never `--draft`). Initial PR creation to trigger CI is not lane
   completion. Normal completion means acceptance criteria addressed,
   verification run, and the current-head CI result recorded from actual
   check-run state for the pushed head SHA; only after that applicable
   verification condition holds is the ready transition performed, so the
   resulting PR is non-draft. If a PR needed for CI was opened as a draft, or
   was left a draft by an earlier stop condition, mark it ready only at that
   point with `gh pr ready <N>` and verify the non-draft state. Record the
   current-head check result before readying. Use
   `references/pr-body-contract.md` when creating or updating the PR body.
11. After the ready transition above (or, when the repo requires drafts, after
   pushing the final implementation commit) and updating the PR Evidence,
    resolve the helper from this installed Tracer skill location, not the target
    repository:

    ```sh
    skill_dir="$(cd "$HOME/.agents/skills/from-issue" && pwd -P)"
    TRACER_REVIEWER_LOGINS=<comma-separated-logins> \
      bun "$skill_dir/../../tooling/review-gate-autosend/review-gate-autosend.ts" <PR_URL>
    ```

    The helper defaults to `TRACER_REVIEW_LAUNCH=auto`, opening the Review Gate
    URL with the per-request userscript guard; `TRACER_REVIEW_LAUNCH=manual`
    prints a visible URL and confirms that no browser was opened or prompt
    submitted. In manual mode, open the URL in a fresh Review Gate conversation
    and submit `@review-gate <PR_URL>` yourself. A trusted verdict for the current
    head suppresses a normal request and prints its verdict and next action.
    Automatic focus safety remains pending operator verification in #319. Stop
    after this request step; review and merge remain downstream. Check-run
    verification in step 10 precedes this request and the ready transition;
    it is not left downstream of them.
12. If blocked or a verified failure cannot be recovered locally, first persist the exact blocker or recovery state durably in the linked GitHub issue or PR comment, then stop with a blocker handoff that names the blocker, the recovery attempted, why it failed, and the next required recovery contract. Terminal stop path: if the run ends at a stop condition (blocked, needs a human decision, verification failing, out of scope) with pushed partial work, including a stop discovered after push or while recording current-head CI in step 10, the PR is or becomes a draft: create it with `--draft`, keep an existing draft, or convert an existing non-draft PR with `gh pr ready --undo <N>`; verify the draft state; and post exactly one PR comment naming the stop condition and the single next action. That one comment is the durable blocker record for this stop; do not post a duplicate blocker comment for it. Do not mark it ready. If the repo's contributing rules require drafts, this draft outcome applies regardless; otherwise follow this step.

## Do not

- Do not triage the issue again.
- Do not emit a second implementation handoff for the same issue.
- Do not silently discard dirty worktree state.
- Do not commit directly on the default branch or include unrelated untracked
  tool, cache, or agent directories in commits or PR evidence.
- Do not carry a pre-rebase or pre-conflict changed-file list into the PR body.
- Do not claim progress when a genuine blocker prevents execution.
