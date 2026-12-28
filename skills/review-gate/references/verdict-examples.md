# review-gate verdict examples

## merge-candidate (configured required checks, non-draft PR)

```verdict
## review-gate: merge-candidate

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 4
blocking-set:
next-action: gh pr merge 123 --squash --match-head-commit 0123456789abcdef0123456789abcdef01234567

### Standards
- [low] [defer] src/logger.ts — logging is noisy but not blocking.

### Spec
- [low] [reject] docs/readme.md — this note is outside the issue scope.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- readiness evidence path: available
- all applicable required checks are green on the current head
- at least one applicable required check exercises the changed paths
- changed files are not all in the docs-only allowlist; ordinary path coverage applies

### Post-merge
- confirm Closes #123 closed the issue
- next eligible ready-for-agent issue
```

## merge-candidate (no required checks configured, non-draft PR)

For this round-1 example, the prior trusted round-0 verdict was emitted before
`next-action:` became mandatory. Its historical header was:

```text
## review-gate: needs-fix
head-sha: 89abcdef0123456789abcdef0123456789abcdef
review-round: 0
reviewed-files: 4
blocking-set: src/auth.ts
```

The missing `next-action:` does not erase that valid prior round. The new
verdict below uses the current writer schema, retains round 1, and counts the
legacy round when evaluating stale findings and the corrective-round breaker.

```verdict
## review-gate: merge-candidate

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 1
reviewed-files: 4
blocking-set:
next-action: gh pr merge 123 --squash --match-head-commit 0123456789abcdef0123456789abcdef01234567

### Standards
- [low] [defer] src/logger.ts — logging is noisy but not blocking.

### Spec
- [low] [reject] docs/readme.md — this note is outside the issue scope.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- readiness evidence path: plan-unavailable (rulesets fall-through; getRulesForBranch returned connector HTTP 400 unsupported endpoint, then getRulesets returned the exact captured plan HTTP 403; getBranch `protected: false`)
- no required checks are configured on the target branch
- at least one green CI/check run on the current head exercises the changed paths
- changed files are not all in the docs-only allowlist; ordinary path coverage applies

### Post-merge
- confirm Closes #123 closed the issue
- next eligible ready-for-agent issue
```

## merge-candidate (docs-only allowlist, draft PR)

```verdict
## review-gate: merge-candidate

head-sha: 2123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 2
blocking-set:
next-action: gh pr ready 203

### Standards
- No blocking findings.

### Spec
- No blocking findings.

### Merge preconditions
- head is still 2123456789abcdef0123456789abcdef01234567
- every changed path matches the canonical docs-only allowlist
- readiness evidence path: available
- all applicable required checks are green at the current head
- `pr-body` check is successful at the current head
- clean Review Gate content review is bound to the same head

### Post-merge
- confirm Closes #203 closed the issue
- next eligible ready-for-agent issue
```

## merge-candidate (clean draft PR with green checks)

```verdict
## review-gate: merge-candidate

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 4
blocking-set:
next-action: gh pr ready 123

### Standards
- No blocking findings.

### Spec
- No blocking findings.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- checks satisfy the current-head readiness path
- draft status is informational; changing it alone does not require another verdict at this SHA

### Post-merge
- confirm Closes #123 closed the issue
- next eligible ready-for-agent issue
```

## needs-fix (scope gap)

```verdict
## review-gate: needs-fix

head-sha: 89abcdef0123456789abcdef0123456789abcdef
review-round: 0
reviewed-files: 3
blocking-set: src/partial.ts
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/456

### Standards
- No blocking findings.

### Spec
- [high] [fix-now] src/partial.ts — the live issue requires persisted updates, but the diff changes only the preview response; the named test asserts the echoed value and never observes persisted state.

### Merge preconditions
- head is still 89abcdef0123456789abcdef0123456789abcdef
- the binding issue's unmet acceptance criterion must be implemented or the PR must be re-scoped before retaining a closer

### Merge Danger

Door: two-way

Blast Radius: a scope mismatch cannot auto-close the governing issue.

### Docs

No documentation change is required for this sample verdict.

### Post-merge
- confirm Closes #312 closed the issue after the scope gap is resolved

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #312 https://github.com/ptstory/tracer-workflow/issues/312
- PR: #456 https://github.com/ptstory/tracer-workflow/pull/456
- harness: <adopter-selected harness>
- model: <model from the authoritative runtime-routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/partial.ts — fundamental-semantic — criterion: persisted updates
- substantive failed heads: 1
- routing rationale: the adopter's authoritative runtime-routing source
```

## needs-human (scope authority conflict)

```verdict
## review-gate: needs-human

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 4
blocking-set:
next-action: gh pr view 123 --web

### Standards
- No blocking findings.

### Spec
- [high] [needs-human] issue body and durable brief — their binding scope conflicts on whether this parent acceptance criterion is required; the reviewer cannot choose which authority governs.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- owner must resolve the issue/brief scope conflict before another review

### Merge Danger

Door: two-way

Blast Radius: resolving scope authority may change the PR's acceptance criteria.

### Docs

No documentation change is required for this sample verdict.

### Post-merge
- not applicable until the owner resolves the binding-scope conflict
```

## needs-fix

```verdict
## review-gate: needs-fix

head-sha: 89abcdef0123456789abcdef0123456789abcdef
review-round: 0
reviewed-files: 7
blocking-set: src/auth.ts
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/456
rebaseline: yes

### Standards
- [high] [fix-now] src/auth.ts — missing auth guard on write path.

### Spec
- [medium] [follow-up-issue] src/metrics.ts — add the optional dashboard work in a new issue.

### Merge preconditions
- head is still 89abcdef0123456789abcdef0123456789abcdef
- fix-now findings resolved

### Post-merge
- confirm Closes #312 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #312 https://github.com/ptstory/tracer-workflow/issues/312
- PR: #456 https://github.com/ptstory/tracer-workflow/pull/456
- harness: <adopter-selected harness>
- model: <model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/auth.ts — implementation-defect — "missing auth guard on write path" (Standards)
- substantive failed heads: 1
- routing rationale: the reviewer's authoritative adopter-specific runtime-routing source
```

## blocked (unverifiable governing issue)

```verdict
## review-gate: blocked

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 4
blocking-set:
next-action: gh api repos/ptstory/tracer-workflow/pulls/123

### Standards
- No blocking findings.

### Spec
- [high] [needs-human] PR binding — the live closing-reference connection or issue metadata could not be read, so the governing scope cannot be established.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- retry `gh api repos/ptstory/tracer-workflow/pulls/123` and `gh api repos/ptstory/tracer-workflow/issues/<n>` read-only calls; do not infer linkage from body prose

### Merge Danger

Door: two-way

Blast Radius: no issue may be closed until live linkage is verifiable.

### Docs

No documentation change is required for this sample verdict.

### Post-merge
- not applicable while governing issue evidence is unavailable
```

## needs-fix (routing source unavailable)

```verdict
## review-gate: needs-fix

head-sha: cd0123456789abcdef0123456789abcdef012345
review-round: 1
reviewed-files: 5
blocking-set: src/config.ts
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/457

### Standards
- [high] [fix-now] src/config.ts — missing validation on the write path.

### Spec
- No blocking findings.

### Merge preconditions
- head is still cd0123456789abcdef0123456789abcdef012345
- fix-now findings resolved

### Post-merge
- confirm Closes #313 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #313 https://github.com/ptstory/tracer-workflow/issues/313
- PR: #457 https://github.com/ptstory/tracer-workflow/pull/457
- routing: unavailable (the reviewer's authoritative adopter-specific routing source could not be read; harness, model, and effort not guessed)
- session: fresh
- diagnosis:
  - src/config.ts — implementation-defect — "missing validation on the write path" (Standards)
- substantive failed heads: 2
- routing rationale: authoritative routing source unreadable; prospective count is prior eligible distinct heads + 1, including this verdict
```

## needs-fix (missing directory creation target)

```verdict
## review-gate: needs-fix

head-sha: 3323456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 2
blocking-set: .impeccable/config.json
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/458

### Standards
- No blocking findings.

### Spec
- [high] [fix-now] .impeccable/config.json — create the missing .impeccable directory with this intended tracked file.

### Merge preconditions
- head is still 3323456789abcdef0123456789abcdef01234567
- fix-now findings resolved

### Post-merge
- confirm Closes #314 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #314 https://github.com/ptstory/tracer-workflow/issues/314
- PR: #458 https://github.com/ptstory/tracer-workflow/pull/458
- harness: <adopter-selected harness>
- model: <model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - .impeccable/config.json — implementation-defect — "create the missing .impeccable directory with this intended tracked file" (Spec)
- substantive failed heads: 1
- routing rationale: the reviewer's authoritative adopter-specific runtime-routing source
```

## needs-fix (draft PR with PR-body contract violation)

```verdict
## review-gate: needs-fix

head-sha: 1023456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 3
blocking-set: PR body
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/124

### Standards
- No blocking findings.

### Spec
- [medium] [fix-now] PR body — missing required Docs explanation violates the PR-body contract; edit the PR description directly.

### Merge preconditions
- head is still 1023456789abcdef0123456789abcdef01234567
- fix-now PR-body contract violation resolved in PR metadata

### Post-merge
- confirm Closes #123 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #123 https://github.com/ptstory/tracer-workflow/issues/123
- PR: #124 https://github.com/ptstory/tracer-workflow/pull/124
- harness: <adopter-selected harness>
- model: <model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - PR body — metadata-evidence — "missing required Docs explanation violates the PR-body contract" (Spec)
- substantive failed heads: 0
- routing rationale: PR-body-only verdict adds 0 to the prospective count; source is the reviewer's adopter-specific routing configuration
```

## needs-human (one-way door, otherwise clean)

```verdict
## review-gate: needs-human

head-sha: fedcba9876543210fedcba9876543210fedcba98
review-round: 0
reviewed-files: 9
blocking-set:
next-action: gh pr view 789 --web

### Standards
- No blocking findings.

### Spec
- No blocking findings.

### Merge preconditions
- Door: one-way
- human review required after ordinary findings are cleared

### Post-merge
- confirm Closes #789 closed the issue
- next eligible ready-for-agent issue
```

## needs-fix (one-way door with fix-now finding)

```verdict
## review-gate: needs-fix

head-sha: fedcba9876543210fedcba9876543210fedcba98
review-round: 0
reviewed-files: 9
blocking-set: src/api.ts
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/789

### Standards
- [high] [fix-now] src/api.ts — ordinary regression on a one-way-door PR must be fixed before human escalation.

### Spec
- No blocking findings.

### Merge preconditions
- Door: one-way
- ordinary fix-now finding takes precedence; human escalation follows after it is cleared

### Post-merge
- confirm Closes #789 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #789 https://github.com/ptstory/tracer-workflow/issues/789
- PR: #789 https://github.com/ptstory/tracer-workflow/pull/789
- harness: <adopter-selected harness>
- model: <model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/api.ts — implementation-defect — "ordinary regression on a one-way-door PR must be fixed before human escalation" (Standards)
- substantive failed heads: 1
- routing rationale: use the reviewer's default executor from their authoritative adopter-specific routing configuration
```

## blocked (stale head)

```verdict
## review-gate: blocked

head-sha: 00112233445566778899aabbccddeeff00112233
review-round: 0
reviewed-files: 2
blocking-set:
next-action: gh pr checks 101

### Standards
- No blocking findings.

### Spec
- No blocking findings.

### Merge preconditions
- only older-head results exist; no current-head evidence counts

### Post-merge
- confirm Closes #101 closed the issue
- next eligible ready-for-agent issue
```

## needs-human (circuit breaker with surviving regression)

```verdict
## review-gate: needs-human

head-sha: 00112233445566778899aabbccddeeff00112233
review-round: 3
reviewed-files: 2
blocking-set:
next-action: gh pr view 101 --web

### Standards
- [high] [fix-now] src/auth.ts — regression remains a human blocking concern after two corrective rounds.

### Spec
- No blocking findings.

### Merge preconditions
- circuit breaker triggered after two prior corrective rounds; human guidance required before further fixes

### Post-merge
- confirm Closes #101 closed the issue
- next eligible ready-for-agent issue
```

## needs-human (explicit human-only finding)

```verdict
## review-gate: needs-human

head-sha: 00112233445566778899aabbccddeeff00112233
review-round: 0
reviewed-files: 2
blocking-set:
next-action: gh pr view 101 --web

### Standards
- [medium] [fix-now] src/config.ts — invalid default breaks the documented configuration path.

### Spec
- [high] [needs-human] src/integration.ts — approval decision outside agent authority is required.

### Merge preconditions
- explicit human-only finding takes precedence over the simultaneous fix-now finding; blocking-set remains empty

### Post-merge
- confirm Closes #101 closed the issue
- next eligible ready-for-agent issue
```

## needs-fix (fix-now findings plus indeterminate readiness)

```verdict
## review-gate: needs-fix

head-sha: 00112233445566778899aabbccddeeff00112233
review-round: 0
reviewed-files: 2
blocking-set: src/auth.ts
next-action: from-pr-review https://github.com/ptstory/tracer-workflow/pull/101

### Standards
- [high] [fix-now] src/auth.ts — missing authorization guard.

### Spec
- No blocking findings.

### Merge preconditions
- readiness evidence path: indeterminate (getRulesForBranch HTTP 400 unsupported endpoint; getRulesets HTTP 403 with a non-plan message)
- fix-now finding must be resolved before merge

### Post-merge
- confirm Closes #101 closed the issue
- next eligible ready-for-agent issue

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #101 https://github.com/ptstory/tracer-workflow/issues/101
- PR: #101 https://github.com/ptstory/tracer-workflow/pull/101
- harness: <adopter-selected harness>
- model: <model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/auth.ts — implementation-defect — "missing authorization guard" (Standards)
- substantive failed heads: 1
- routing rationale: use the reviewer's default executor from their authoritative adopter-specific routing configuration
```

## needs-human (agent-unremediable browser evidence)

```verdict
## review-gate: needs-human

head-sha: 0123456789abcdef0123456789abcdef01234567
review-round: 1
reviewed-files: 1
blocking-set:
next-action: gh pr view 21 --web

### Standards
- No blocking findings.

### Spec
- [medium] [needs-human] PR browser evidence — The binding acceptance criterion requires current-head browser evidence, but this reviewer cannot upload PR attachments through its GitHub interface. Manual verification checklist:
  - Check: inspect the updated CSS rendering at desktop and mobile widths.
  - Where: open the Netlify deploy preview linked from PR #21.
  - Expected result: the +/-1 CSS change matches the intended layout without overlap; a human attaches screenshots to the PR through GitHub.

### Merge preconditions
- head is still 0123456789abcdef0123456789abcdef01234567
- human must complete the browser-evidence checklist before merge

### Post-merge
- confirm Closes #21 closed the issue
- next eligible ready-for-agent issue
```

## needs-human (no capable check for changed CSS)

```verdict
## review-gate: needs-human

head-sha: 1123456789abcdef0123456789abcdef01234567
review-round: 0
reviewed-files: 1
blocking-set:
next-action: gh pr view 21 --web

### Standards
- No blocking findings.

### Spec
- [medium] [needs-human] CSS readiness — The repository has no configured CI/check capable of exercising the changed CSS paths; its Netlify checks report deployment only. Manual verification checklist:
  - Check: inspect the changed CSS behavior in the deployed page at desktop and mobile widths.
  - Where: open the Netlify deploy preview linked from PR #21's checks.
  - Expected result: the +/-1 CSS change renders as intended with no visual regression.

### Merge preconditions
- head is still 1123456789abcdef0123456789abcdef01234567
- no configured CI/check exercises the changed CSS; human must complete the preview checklist

### Post-merge
- confirm Closes #21 closed the issue
- next eligible ready-for-agent issue
```

## Directory targets

A trailing slash is the only way a finding marks its target as a directory.
The fixer's ledger does not read directory words in the finding's prose, so a
target without the slash is a file path, and a marked directory target is not
actionable. To have the fixer create a missing directory, name an intended
tracked file inside it.

A directory the finding means as a directory, which the ledger refuses:

```text
blocking-set: docs.md/

- [high] [fix-now] docs.md/ — Create docs.md as a directory for the guide pages.
```

The same need written so the fixer can act on it:

```text
blocking-set: docs.md/index.md

- [high] [fix-now] docs.md/index.md — Create the docs.md directory with this index page.
```

A file target whose wording mentions a directory stays a file:

```text
blocking-set: docs/guide.md

- [medium] [fix-now] docs/guide.md — Create the file docs/guide.md; the existing archive/guide.md/ directory is unrelated.
```

## Fixer handoff diagnosis cases

Each case shows the blocking set and the prior counted-head total the reviewer
started from, then the handoff it writes. `prior counted heads` is context for
the example, not a verdict field. Model placeholders stand for whatever the
reviewer's authoritative routing source names; no case names a real model.
The cases assume a routing source that allows escalation at the second counted
head, or at once for `fundamental-semantic` with a cited criterion.

### Ordinary first failure

One implementation defect on the first reviewed head. The head counts, and the
default model fixes it.

```handoff
blocking-set: src/auth.ts
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #312 https://github.com/ptstory/tracer-workflow/issues/312
- PR: #456 https://github.com/ptstory/tracer-workflow/pull/456
- harness: <adopter-selected harness>
- model: <default model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/auth.ts — implementation-defect — "missing auth guard on write path" (Standards)
- substantive failed heads: 1
- routing rationale: first counted head; default route
```

### Second counted implementation-defect (escalation allowed)

A second distinct head fails on an implementation defect. Both heads count, so
the routing source's escalation threshold can apply.

```handoff
blocking-set: src/config.ts
prior counted heads: 1

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #313 https://github.com/ptstory/tracer-workflow/issues/313
- PR: #457 https://github.com/ptstory/tracer-workflow/pull/457
- harness: <adopter-selected harness>
- model: <escalation model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/config.ts — implementation-defect — "missing validation on the write path" (Standards)
- substantive failed heads: 2
- routing rationale: second counted head; escalation threshold reached
```

### Fundamental-semantic at round 0 against a clear criterion (escalation allowed)

The first head solves a different problem than the issue's acceptance criterion
states. The evidence cites the criterion, so the finding is
`fundamental-semantic` and immediate escalation is allowed.

```handoff
blocking-set: src/export.ts
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #901 https://github.com/ptstory/tracer-workflow/issues/901
- PR: #911 https://github.com/ptstory/tracer-workflow/pull/911
- harness: <adopter-selected harness>
- model: <escalation model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/export.ts — fundamental-semantic — criterion: "export writes one row per session, not per message" (issue #901 acceptance criteria)
- substantive failed heads: 1
- routing rationale: fundamental-semantic against a cited criterion; escalation allowed at round 0
```

### Ordinary high-severity finding at round 0 (no escalation)

A high-severity bug on the first head is still an implementation defect.
Severity does not route; the default model fixes it.

```handoff
blocking-set: src/session.ts
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #902 https://github.com/ptstory/tracer-workflow/issues/902
- PR: #912 https://github.com/ptstory/tracer-workflow/pull/912
- harness: <adopter-selected harness>
- model: <default model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/session.ts — implementation-defect — "session token is written to the log on every request" (Standards, high severity)
- substantive failed heads: 1
- routing rationale: first counted head; severity does not change the route
```

### Prior human-decision heads do not count

Three earlier heads stopped on human decisions and did not count. This head
fails only on metadata and evidence, so it does not count either.

```handoff
blocking-set: PR body, docs/release-notes.md
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #903 https://github.com/ptstory/tracer-workflow/issues/903
- PR: #913 https://github.com/ptstory/tracer-workflow/pull/913
- harness: <adopter-selected harness>
- model: <default model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - PR body — metadata-evidence — "Tests section lists no test node IDs" (Spec)
  - docs/release-notes.md — metadata-evidence — "release note missing for the changed flag" (Spec)
- substantive failed heads: 0
- routing rationale: no counted heads; earlier human-decision heads and this metadata-only head are excluded
```

### Mixed metadata-evidence and implementation-defect (the defect governs)

The head has a metadata finding and an implementation defect. The defect makes
the head count.

```handoff
blocking-set: PR body, src/queue.ts
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #904 https://github.com/ptstory/tracer-workflow/issues/904
- PR: #914 https://github.com/ptstory/tracer-workflow/pull/914
- harness: <adopter-selected harness>
- model: <default model from the reviewer's authoritative routing source>
- reasoning effort: High
- session: fresh
- diagnosis:
  - PR body — metadata-evidence — "missing required Docs explanation" (Spec)
  - src/queue.ts — implementation-defect — "retry loop never backs off" (Standards)
- substantive failed heads: 1
- routing rationale: the implementation defect counts the head; first counted head
```

### Ambiguous requirement (stop, no model)

The issue does not say which of two behaviors it wants, and no criterion settles
it. This is a stop category: no model, no count, and an owner decision.

```handoff
blocking-set: src/dedupe.ts
prior counted heads: 0

### Fixer handoff
- repository: ptstory/tracer-workflow
- issue: #905 https://github.com/ptstory/tracer-workflow/issues/905
- PR: #915 https://github.com/ptstory/tracer-workflow/pull/915
- harness: <adopter-selected harness>
- model: none (no escalation, owner decision)
- reasoning effort: High
- session: fresh
- diagnosis:
  - src/dedupe.ts — ambiguous-requirement — "issue #905 does not say whether duplicates keep the first or the last timestamp" (Spec)
- substantive failed heads: 0
- routing rationale: stop category; no fixer route until the owner decides
- owner decision: keep the first or the last timestamp for duplicate rows
```
