# Review Gate — Custom GPT package v1.4.0

This folder holds only what changed since `v1.3.0`. Everything else stays at its
earlier path, which is immutable.

## What the live GPT should contain

| GPT field | Source in this repository |
|---|---|
| Instructions | `actions/review-gate-gpt/v1.4.0/custom-gpt-instructions.md` (paste the whole file; it must stay under 8,000 characters) |
| Knowledge | `actions/review-gate-gpt/v1.1.0/knowledge/review-gate-constitution.md` |
| Knowledge | `actions/review-gate-gpt/v1.2.0/knowledge/review-gate-procedure-extras.md` |
| Knowledge | `skills/review-gate/references/verdict-contract.md` (canonical; re-upload whenever it changes on `main`) |
| Action schema | `actions/review-gate-gpt/v1.1.0/actions/github-review-gate.openapi.yaml` (unchanged; no re-import needed) |
| Action auth | dedicated review account PAT; see `actions/review-gate-gpt/v1.1.0/actions/IMPORT.md` |

Builder fields: `../v1.2.0/builder.md`.

## Changes from v1.3.0

- Every `needs-fix` verdict carries a `### Fixer handoff` block in the
  human-readable body (repository, issue, PR, harness, model, reasoning
  effort, session, substantive failed-head count, routing rationale), filled
  from the operator routing source (`OPERATOR.md` in the
  operator-profile repository) by reference only, per
  `skills/review-gate/references/verdict-contract.md`. The block is prose,
  not a parser field; `next-action:` is unchanged. If the routing source
  cannot be read, the block says `routing: unavailable` and names the
  missing source; never guess model or effort.
- All other v1.3.0 behavior is unchanged.

Follow the v1.2.0 load-check and known-gap guidance.
