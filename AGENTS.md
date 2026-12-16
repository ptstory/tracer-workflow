# Agent Contract — ptstory/tracer-workflow

This repo uses an issue-backed, PR-mediated, evidence-first workflow.
Planning/review and execution are separate worker responsibilities. GitHub issues,
PRs, commits, comments, and check runs are the durable coordination layer.
Portable runtime integration boundaries live in `RUNTIME.md`; adopters select
their own product bindings, which do not redefine the workflow contract.

## Issue tracker

GitHub (`gh`). Authoritative for issue scope, acceptance criteria, and state.

## Default branch

main

## Triage label mapping

Label authority: tracer-adoption:v1

The root [`tracer-adoption:v1`](tracer-adoption:v1) artifact is the machine-readable source of truth for canonical-to-actual GitHub label mappings. Do not duplicate that mapping here. `skills/setup-tracer` applies the contract to adopter repositories.

## Workflow contract

Follow `WORKFLOW.md` as the repo-specific contract: GitHub is the durable source
of truth, work is one issue per branch and PR, and every PR must carry an
evidence bundle with exact commands and results anchored to its head SHA. The
check-run gate and slice-contract rule govern readiness; merge remains a manual
or explicitly authorized action. Repo-specific commands, runtime constraints,
and safety rules live in `.agents/repo-context.md`.

## TODO

<!-- scaffold leaves repo-specific TODOs here -->
