# Tracer Review Gate Watcher

The Herdr watcher reports trusted, current-head Review Gate verdicts to the active Herdr session. It dispatches one `from-pr-review` run for eligible `gate:needs-fix` verdicts into the unique Herdr workspace owning the PR branch. `gate:needs-human` remains notification-only. It never selects issues, runs Review Gate, or merges.

## Install

Link this repository's plugin manifest into Herdr:

```sh
herdr plugin link /path/to/tracer-workflow/tooling/herdr-watcher --enabled
```

The plugin runs as a Herdr startup hook. Its foreground listener subscribes to workspace/worktree lifecycle events and reconciles configured GitHub repositories against a live Herdr snapshot. It exits when the plugin is disabled or Herdr shuts down; reconnects and periodic refreshes reconcile missed events. No detached daemon or launchd job is used. Disable stops future dispatches; an invocation already running will finish or exit when its Herdr session becomes unavailable. A fixer pane already launched is independent of the watcher hook and may finish.

## Configure

Create the plugin config file at the path printed by `herdr plugin config-dir tracer.review-gate-watcher`, then copy `config.example.toml` to `config.toml` there and replace the example repository with the watched repository and trusted Review Gate reviewer logins. Set `TRACER_REVIEWER_LOGINS` in Herdr's process environment to the same comma-separated trusted reviewer list; the listener fails closed if it is absent:

```toml
repositories = ["owner/repo"]
reviewer_logins = ["review-bot"]
refresh_interval_seconds = 60
```

Use authenticated `gh` with read access to each configured repository. Each open pull request must close exactly one open governing issue. Pull requests without a unique open issue, with HITL/needs-human/needs-fix/ready-for-human markers, or with unclear issue autonomy are ignored. Issues labeled `blocked`, `needs-info`, or `needs-triage` are also ignored. Add explicit `Autonomy: AFK-safe` to a governing issue body to make its notifications eligible; titles marked `[HITL]` or `[needs-human]` and explicit human-autonomy values remain excluded. The `ready-for-agent` label alone does not authorize an actionable notification.

The trusted allowlist, verdict parser, current-head freshness, label agreement, and circuit-breaker decisions come from `tooling/lib/verdict.ts` and `tooling/lib/review-gate-eligibility.ts`. GitHub identity, open PR state and title authorization, branch, head, labels, native issue blockers, comments, Herdr worktree provenance, plugin state, workspace, panes, and pane processes are checked before dispatch. Required target-branch checks must be configured and successful in current-head check-run/status evidence at both preflight and final authorization; failed, missing, pending, or unavailable verification stops with a recovery notification and no fixer pane. Missing or ambiguous ownership, active fixer state, failed API reads, stale/malformed/untrusted verdicts, label disagreement, HITL markers, blockers, and exhausted corrective rounds also fail closed. The PR checkout must be clean and its current commit must match the GitHub PR head before dispatch.

## Dispatch and notifications

- `gate:needs-fix`: after re-reading current PR, governing issue, blocker, verdict, and Herdr workspace state, split one pane in the uniquely owning linked worktree, label it for the PR, then run `crush run` with the canonical `from-pr-review <PR_URL>` prompt. The prompt carries explicit repository, workspace, branch, head, and dispatch identity. It authorizes only commits and pushes to the existing PR branch, forbids merge and force-push, and ends with the exact `@review-gate <PR_URL>` action.
- `gate:needs-human`: notify with the PR URL plus the exact current verdict `next-action`; never dispatch it.
- `gate:blocked` and needs-fix PRs with HITL labels: send a deduplicated stop notification without creating a pane. HITL labels on the governing issue remain excluded. Missing/ambiguous worktree ownership, active fixer commands, open native blockers, unavailable APIs, stale/malformed/untrusted verdicts, label disagreement, and exhausted corrective rounds also notify without creating a pane; idle panes are not treated as active fixers.

Notification and dispatch keys are stored under Herdr's plugin state directory with private file permissions. A dispatch reservation is written before pane creation and remains consumed if the result is ambiguous, preventing replay from starting a second fixer for that PR/head. Reconciliation retains keys for open PRs so reconnects and missed events do not repeat an action. Changing the verdict away and back on the same unchanged head remains actioned; a new head gets a distinct dispatch identity.

## Local checks

```sh
bun test tooling/herdr-watcher/watcher.test.ts tooling/lib/review-gate-eligibility.test.ts --reporter=dot
bun run typecheck
```

Run `bun run tooling/herdr-watcher/watcher.ts --check` with Herdr's plugin config environment to validate config without connecting to Herdr or GitHub. `--once` performs one live reconciliation and requires a running Herdr session.

## Manual Herdr verification

1. On a disposable authorized PR in an open Herdr linked worktree, enable the plugin and configure the watched repository and reviewer. Publish a trusted current-head needs-fix verdict with no HITL markers or open native blockers. Verify the PR branch is clean and at the reported PR head. Verify exactly one new pane appears in the owning workspace and Radar, labeled for the PR, running `crush run` in the matching PR checkout with the repository/workspace/head identity. Verify the prompt follows `from-pr-review`, does not merge, and ends with `@review-gate <PR_URL>`.
2. Trigger reconciliation again by reconnecting Herdr or reopening the worktree. Verify there is no second fixer pane for the same PR/head, including while the fixer is active.
3. Set the PR to a trusted current-head needs-human verdict. Verify the notification contains the PR URL and exact next-action, with no fixer pane.
4. Disable the plugin while its startup listener is active, then present a new eligible test verdict. Verify it starts no new fixer. Disabling the plugin prevents future watcher dispatch but does not terminate an already-running fixer, which may finish.
5. Stop the Herdr session while the watcher is waiting, then restart Herdr and verify it reports the unavailable-session recovery action. Confirm the watcher does not resume or dispatch until Herdr is available and the plugin is enabled. An already-launched fixer may finish or exit with its Herdr session; shutdown does not guarantee completion.
