# Review Gate — Custom GPT package v1.5.0

This folder holds only what changed since `v1.4.0`. Everything else stays at its
earlier path, which is immutable.

## What the live GPT should contain

| GPT field | Source in this repository |
|---|---|
| Instructions | `actions/review-gate-gpt/v1.5.0/custom-gpt-instructions.md` (paste the whole file; it must stay under 8,000 characters) |
| Knowledge | `actions/review-gate-gpt/v1.1.0/knowledge/review-gate-constitution.md` |
| Knowledge | `actions/review-gate-gpt/v1.2.0/knowledge/review-gate-procedure-extras.md` |
| Knowledge | `skills/review-gate/references/verdict-contract.md` (canonical; re-upload whenever it changes on `main`) |
| Action schema | `actions/review-gate-gpt/v1.1.0/actions/github-review-gate.openapi.yaml` (unchanged; no re-import needed) |
| Action auth | dedicated review account PAT; see `actions/review-gate-gpt/v1.1.0/actions/IMPORT.md` |

Builder fields: `../v1.2.0/builder.md`.

## Changes from v1.4.0

- The `### Fixer handoff` block gains a required `diagnosis:` entry: one line
  per blocking finding, `<blocking target> — <category> — <evidence link or
  quoted line>`, using the nine categories defined in
  `skills/review-gate/references/verdict-contract.md`.
- The substantive failed-head count includes a head only if at least one
  blocking finding is `implementation-defect` or `fundamental-semantic`.
- Routing follows the diagnosis, not severity. When a stop category is present,
  the handoff writes `model: none (no escalation, owner decision)` and an
  `owner decision:` line.
- To fit the 8,000-character limit, other v1.4.0 sentences are reworded more
  compactly, with the same rules.
- `verdict-contract.md` changed in the same PR, so re-upload it to Knowledge
  after it merges.
- All other v1.4.0 behavior is unchanged.

Follow the v1.2.0 load-check and known-gap guidance.
