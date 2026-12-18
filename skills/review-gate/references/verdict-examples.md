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
- substantive failed heads: 1
- routing rationale: the reviewer's authoritative adopter-specific runtime-routing source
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
