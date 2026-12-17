# Handoff shape

What `from-pr-review` emits at the end. The point is that the gate result is
**data**, not prose — so you (or the next agent) can act on it without re-reading
a narrative.

```
PR: owner/repo#N
head SHA (before → after): <old> → <new>
base: main

Disposition ledger:
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: fix-now        | reasoning: <one line> | done: <commit sha>
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: fix-now        | reasoning: <one line> | done: PR body <verified correction record URL>
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: follow-up-issue | reasoning: <one line> | issue: #M
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: defer          | reasoning: <one line> | left open: <reason>
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: reject         | reasoning: <one line> | reply posted
  <source> | <file/area> | finding: <reviewer's wording> | severity: <reviewer severity> | disposition: needs-human    | reasoning: <one line> | handed back

Local evidence (bundle, not a readiness claim):
  <cmd> → <result>
  <cmd> → <result>

Check-run gate (head SHA <new>):
  <check name> : <success|failure|pending|neutral>
  <check name> : <success|failure|pending|neutral>
  required-all-green: <true|false>
  Readiness evidence path: <available|plan-unavailable|indeterminate>

Follow-up issues created: [#M, ...] or none

Readiness: ready
   — OR —
Readiness: blocked-on: <red/pending check names> and/or <open deferrals>

Next action: <one fresh-session invocation or `nothing — done`>
```

## Ledger source identities

- `<source>` is `thread <id>` for a genuine inline thread, `gate <verdict-permalink>#finding-<n>` for a gate-only finding (`<n>` is its 1-based order among the verdict's Standards and Spec finding rows), or `thread <id> + gate <verdict-permalink>#finding-<n>` when one finding maps to both.
- Never fabricate a thread id. Gate-only rows have no thread id and receive no thread reply or resolution; record their outcomes durably on the PR with source identity and evidence.
- `<file/area>` is the actionable target or targets, including literal `PR body` or a missing-directory creation path such as `.impeccable/config.json`.
- A `fix-now` code row's `done:` carries the commit SHA. A `fix-now` `PR body` metadata row's `done: PR body <verified correction record URL>` records the existing verified same-head correction evidence without a code commit; bare `done: PR body` is accepted only alongside a pushed code pass.
- Cells are `|`-separated, so write a literal `|` inside any ledger cell as `\|` and a literal
  `\` as `\\`, the same escape `formatDispositionLedgerRow` in `tooling/lib/review-gate-eligibility.ts` writes. A finding worded `a || b` is recorded as `finding: a \|\| b`; an unescaped pipe splits the row into extra cells and the row is rejected. Copy the reviewer's wording otherwise unchanged.

## Rules for the readiness line

- `ready` is permitted **only** when `required-all-green: true` for the *after*
  SHA and there are no open fix-now items.
- Open defers and `follow-up-issue` items do not block `ready` on their own (they were a verdict, not a
  failure) — but they are listed so the merge decision sees them.
- Never emit "looks good", "LGTM", or any prose in place of the gate result.
- If checks never settle (still pending after the poll budget), readiness is
  `blocked-on: checks pending` — not `ready`, not a guess.
- State the canonical readiness evidence path as `available`, `plan-unavailable`,
  or `indeterminate`, following `skills/review-gate/references/verdict-contract.md`.
  `plan-unavailable` is not by itself a blocker when the contract's exact evidence
  conditions hold; `indeterminate` readiness is blocked.
- Poll actual checks for the after SHA every 30 seconds, up to 20 polls, re-reading
  the PR head each time. Restart verification if the head changes. A failure caused
  by this pass is repaired in the same pass before polling the resulting head again.
- Choose `Next action` in this order: pending current-head checks →
  `gh pr checks <N>`; an external or unremediable red check → its concrete repair
  or inspection command; only after a pushed fix has settled green checks at the
  current head → the normal review-gate-autosend invocation. Never launch Review
  Gate while current-head checks are pending or red.
- If no push occurred because findings received non-`fix-now` dispositions, the
  same-head `needs-fix` verdict remains current and readiness stays blocked. Do not
  manually launch `@review-gate` or bypass the autosend same-head guard; name the
  actual outstanding follow-up issue (`gh issue view <M> --web`) or human hand-back
  (`gh pr view <N> --web`). If no finding, disposition, thread, or PR body changed
  and no action remains, do not trigger a duplicate review at the unchanged head;
  use `nothing — done`. Never emit `from-pr-review` as its own next action.

## Regression fixtures

### No push after disposition

```handoff
head SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
Disposition: follow-up-issue #123; same-head needs-fix verdict remains current
Readiness: blocked-on: current-head needs-fix verdict; follow-up issue #123
Next action: gh issue view 123 --web
```

### No push and no new PR state

```handoff
head SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
Readiness: blocked-on: current-head needs-fix verdict; no new PR state to review
Next action: nothing — done
```

### Checks still pending after poll budget

```handoff
Check-run gate (head SHA bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb):
  CI : pending
  required-all-green: false
Readiness: blocked-on: checks pending
Next action: gh pr checks 123
```

### External red check

```handoff
Check-run gate (head SHA cccccccccccccccccccccccccccccccccccccccc):
  CI : failure
  required-all-green: false
Readiness: blocked-on: CI failure
Next action: gh run view 123 --log-failed
```

### Pushed fix with settled green checks

```handoff
Check-run gate (head SHA eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee):
  CI : success
  required-all-green: true
Readiness: ready
Next action: review-gate-autosend <PR_URL>
```

### Plan unavailable, canonical no-required-check path

```handoff
Check-run gate (head SHA dddddddddddddddddddddddddddddddddddddddd):
  CI : success
  required-all-green: true
  Readiness evidence path: plan-unavailable
Readiness: ready
```

### PR-body finding history

```handoff
Round 0 finding: PR body Docs line refers to README.md.
Round 1 evidence: PR body Docs line changed after the prior verdict; README.md did not change.
Disposition: evaluate the changed PR-body text, not stale based on the unchanged README.md anchor.
```

### Gate-only finding with no inline thread

```handoff
PR: acme/repo#123
head SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

Disposition ledger:
  gate https://github.com/acme/repo/pull/123#issuecomment-9#finding-1 | src/api.ts | finding: missing auth guard | severity: high | disposition: fix-now | reasoning: verified blocking finding | done: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

Readiness: ready
Next action: review-gate-autosend https://github.com/acme/repo/pull/123
```

### Missing-directory creation target

```handoff
Disposition ledger:
  gate https://github.com/acme/repo/pull/123#issuecomment-9#finding-1 | .impeccable/config.json | finding: create the missing .impeccable directory with this tracked file | severity: high | disposition: fix-now | reasoning: verified missing-directory target | done: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
```

### PR-body-only gate finding

```handoff
head SHA (before → after): aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa → aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
Disposition ledger:
  gate https://github.com/acme/repo/pull/123#issuecomment-9#finding-1 | PR body | finding: evidence SHA is stale | severity: high | disposition: fix-now | reasoning: verified metadata correction | done: PR body https://github.com/acme/repo/pull/123#issuecomment-20
Readiness: blocked-on: current-head needs-fix verdict; fresh review after verified PR-body correction
Next action: review-gate-autosend <PR_URL>
```

### Overlapping thread and gate finding

```handoff
Disposition ledger:
  thread 7 + gate https://github.com/acme/repo/pull/123#issuecomment-9#finding-1 | src/api.ts | finding: missing auth guard | severity: high | disposition: fix-now | reasoning: same ask as thread, judged once | done: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
```
