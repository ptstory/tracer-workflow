# Workflow stage authority and source inventory

This inventory records Tracer's repository-owned workflow authorities and their
source-to-consumer relationships. `WORKFLOW.md` defines workflow semantics and
the stage chain. `RUNTIME.md` defines portable integration boundaries. Tool
selection, installation state, and deployment observations vary by adopter and
do not establish workflow policy.

## How to read the inventory

- **Canonical authority** names the repository-owned policy or contract.
- **Consumer** names the stage or integration that uses that source.
- **Status** distinguishes repository-backed ownership from optional or
  adopter-specific deployment; it makes no claim about live runtime state.

## Canonical stage inventory

| Stage / policy | Canonical authority | Consumer / boundary | Status |
|---|---|---|---|
| Planning and issue creation | `WORKFLOW.md`; optional upstream `to-tickets` method | Issues may be filed directly or through a separately selected planning tool. GitHub is the durable issue store. | Workflow boundary only; planning tools are adopter-selected. |
| `triage-queue` | `prompts/triage-queue.md` | Optional shallow selector for incoming or untriaged work. | Tracer-owned prompt; loading is adopter-specific. |
| `agent-brief` | `prompts/agent-brief.md` | Deep single-item triage that writes a durable GitHub brief. | Tracer-owned prompt; loading is adopter-specific. |
| `from-issue` | `skills/from-issue/SKILL.md` and its referenced PR-body contract | Executes one ready issue and produces a PR with a closing reference and evidence. | Tracer-owned skill; execution runtime is adopter-selected. |
| `setup-tracer` | `skills/setup-tracer/SKILL.md` and `tooling/setup-tracer/` | Applies `tracer-adoption:v1` labels, pointers, and triage docs to one adopter repository, then verifies with `tooling/doctor`. | Tracer-owned setup skill; target repository state is per apply run. |
| PR evidence, checks, readiness, and landing | `WORKFLOW.md`, `skills/from-issue/references/pr-body-contract.md`, and `skills/review-gate/references/verdict-contract.md` | GitHub issues, PRs, commits, comments, and check runs hold durable state; configured checks and issue-level authority govern landing. | Tracer-owned repository contract; live state is per artifact and head SHA. |
| `review-gate` | `skills/review-gate/PROMPT.md` and `skills/review-gate/references/verdict-contract.md`; examples are non-authoritative | A review surface applies the contract and records a SHA-bound verdict. | Tracer-owned contract; review integration is adopter-selected. |
| `from-pr-review` | `skills/from-pr-review/SKILL.md` and `skills/from-pr-review/references/disposition-rules.md` | Applies approved dispositions for a current needs-fix review. | Tracer-owned fixer contract; execution runtime is adopter-selected. |
| `next` | `skills/next/SKILL.md`; issue #30 owns a future selector | Safety stub only; `tracer resume` handles documented PR-only routing. | Selector remains intentionally incomplete until its issue lands. |
| `continuity-preflight` | `prompts/continuity-preflight.md` and its replay fixtures | Read-only scoped intake before substantive planning writes. | Tracer-owned prompt; no automatic enforcement is implied. |
| Review Gate poller | `tooling/review-gate-poller/` | Optional legacy automation; runtime decoupling is tracked by #184. | Parked integration, not a workflow authority or required deployment. |
| Adopted upstream skills | Their upstream sources | Used only where a Tracer consumer explicitly names the dependency. Includes `gh-triage-queue`, `to-issues`, `requesting-code-review`, and `receiving-code-review` when separately adopted. | Tracer does not claim upstream deployment state or vendor upstream semantics. |

## Adopter-specific deployment boundary

Model selection, account details, installed paths, credentials, and
single-machine or single-session evidence are outside this public workflow
contract. Each adopter keeps those records with its own runtime configuration.
This inventory makes no claim about a particular deployment's current revision
or loading state.

## Verification and ownership rules

1. `WORKFLOW.md` owns the stage chain and substantive Tracer workflow rules;
   `RUNTIME.md` owns only portable integration boundaries.
2. A checked-in source or test establishes repository state, not a claim that a
   cloud or local runtime loaded the same content.
3. Adopted upstream stages retain their upstream semantic owner; do not copy
   their semantics into Tracer authority.
4. Keep runtime selection, installation configuration, and per-machine evidence
   with the adopter. Do not promote those observations into workflow policy.
