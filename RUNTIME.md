# Runtime integration boundaries

This file records portable runtime constraints, not one deployment's current tool or model choices. Runtime selection and configuration belong to each adopter; changing them must not change the workflow protocol in `WORKFLOW.md`.

## Durable coordination

| Responsibility | Workflow boundary |
|---|---|
| Durable coordination and workflow authority | GitHub issues, pull requests, comments, commits, and check runs |
| Planning, implementation, and review workers | Adopter-selected tools and interactive sessions |
| Review-gate execution | An adopter-selected review surface applying the canonical contract in `skills/review-gate/` |
| Runtime automation | Optional integrations do not replace GitHub state or change workflow eligibility |

## Runtime automation

The review-gate poller is disabled. It is an optional integration and does not
change workflow protocol or GitHub authority. The poller dispatches fixes only;
reviews run through `codex-gate`. Adopters that enable the poller configure one
command surface with `RG_HARNESS_COMMAND` (a JSON array of non-empty strings);
the documented default is `codex exec`, used for automated fix dispatch.
Unavailable commands, authentication failures, and plan or usage exhaustion stop
the run and are reported; no fallback to another harness, provider, model, or
paid billing path is permitted.

## Rules

- Product choices belong in an adopter's deployment configuration when swapping them does not change Tracer semantics.
- GitHub is part of the protocol, not merely a runtime choice: durable issue, PR, check, and verdict state is the coordination contract.
- Interactive sessions and local worktrees are workers, not workflow authority.
- Keep machine paths, account details, model routing, and installed-runtime observations outside this portable contract.
