# tracer-workflow

Tracer is a GitHub issue-to-PR workflow for AI-assisted coding, with evidence and review bound to the pull request's head commit.

The repository defines reusable workflow stages, skills, contracts, and tooling. Runtime and deployment choices belong to each adopter.

## The chain

`issue (direct or optional planning/triage) → from-issue → PR + evidence → @review-gate ⇄ from-pr-review (needs-fix) → retest + check-run gate → merge candidate / human stop`

`next` is a safety stub until #30, not a working selector. For PRs, `TRACER_REVIEWER_LOGINS="reviewer-login" bun run tracer resume "https://github.com/owner/repo/pull/123"` resolves the current head and Review Gate verdict, then prints one next-stage invocation or a terminal/human state. Set `TRACER_REVIEWER_LOGINS` to the comma-separated trusted reviewer GitHub logins used by your Review Gate; it is required, and the command fails closed if unset or empty. The command performs GitHub reads only; issue and repository routing are not supported.

![Durable-state overview showing disposable sessions and local work crossing into GitHub issues, PRs, SHA-bound verdicts, current-head checks, trusted remote refs, and drift detectors.](./docs/diagrams/tracer-durable-state.svg)

![PR review loop showing a fresh review stamped to SHA A, a needs-fix push producing SHA B and making the prior verdict stale, current-head checks, hard-stop states, and AFK authorized automatic landing versus HITL human merge.](./docs/diagrams/tracer-review-loop.svg)

## One verified example

[Issue #242](https://github.com/ptstory/tracer-workflow/issues/242) was completed by [merged PR #271](https://github.com/ptstory/tracer-workflow/pull/271), which includes its head-SHA evidence bundle. The PR's [merge-candidate review-gate verdict](https://github.com/ptstory/tracer-workflow/pull/271#issuecomment-6964767500) records the review loop. Follow the [five-minute walkthrough](./docs/showcase-walkthrough.md) for the evidence trail and its safeguards.

## What is in this repo

| Path | What it is | Status |
|---|---|---|
| [`skills/from-issue/`](./skills/from-issue/) | Issue execution contract | Reusable; runtime selected by adopter |
| [`skills/from-pr-review/`](./skills/from-pr-review/) | Review-fix return contract | Reusable; runtime selected by adopter |
| [`skills/setup-tracer/`](./skills/setup-tracer/) | Adoption setup for `tracer-adoption:v1` | Reusable; applies to an adopter repository |
| [`skills/review-gate/`](./skills/review-gate/) | Canonical review-gate contract | Applied by an adopter-selected review surface |
| [`actions/review-gate-gpt/`](./actions/review-gate-gpt/) | Versioned integration package | Optional; deployment is adopter-owned |
| [`tooling/from-issue-preflight/`](./tooling/from-issue-preflight/) | Issue branch/evidence preflight helper | Tracer-owned tooling for `from-issue` |
| [`tooling/review-gate-poller/`](./tooling/review-gate-poller/) | Legacy review-gate poller integration | Optional; runtime decoupling is tracked in #184 |
| [`tooling/launch-lanes/`](./tooling/launch-lanes/) | Explicit-issue lane launcher | Optional runtime integration; not part of workflow authority |
| [`tooling/skill-eval/`](./tooling/skill-eval/) | Minimal with/without skill evaluation harness | Optional local tooling; requires OpenCode |
| [`skills/next/`](./skills/next/) | Future next-work selector | Stub until #30 |
| [`docs/architecture/WORKFLOW-STAGE-INVENTORY.md`](./docs/architecture/WORKFLOW-STAGE-INVENTORY.md) | Repository-owned stage authorities and consumers | Read-only source map; deployment observations are adopter-specific |

## Using a piece of it

Tracer's custom skills live in `skills/`. Configure the runtime you choose to load the relevant skill directories; installation locations and mechanisms vary by adopter. Keep the repository source authoritative when linking or copying skills.

The versioned Review Gate integration package is under [`actions/review-gate-gpt/`](./actions/review-gate-gpt/). Runtime integrations and setup diagnostics are optional and do not replace the workflow contracts or GitHub's durable state.

## Repository commands

Run `bun test` for the repository suite and `bun run typecheck` for the TypeScript check. Optional integrations and their adopter-specific setup are documented beside the relevant tooling. See [RUNTIME.md](./RUNTIME.md) for portable integration boundaries.

## Reference

- [Workflow contract](./WORKFLOW.md)
- [Workflow-stage authority and source inventory](./docs/architecture/WORKFLOW-STAGE-INVENTORY.md)
- [Context and vocabulary](./CONTEXT.md)
- [Review-gate verdict contract](./skills/review-gate/references/verdict-contract.md)
