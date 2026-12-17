---
name: setup-tracer
description: >
  Apply the Tracer adoption contract to one GitHub repository: create the
  canonical and gate labels, write tracer-adoption:v1, add the AGENTS.md and
  WORKFLOW.md pointers, write docs/agents/triage-labels.md, add a minimal CI
  workflow when none exists, keep the issue-tracker doc's Wayfinding operations
  section current, and finish by running tooling/doctor as proof. Use when a
  repository is being adopted into the Tracer workflow or when adoption drift is
  reported.
---

# setup-tracer

Apply `tracer-adoption:v1` to one target repository. The command is idempotent:
a second run on a conforming target makes no file writes and no label creates.

## Inputs

- Target repository path. Resolve it from the user request or the current
  checkout; do not guess a remote repository.
- The tracer-workflow source checkout that contains `tracer-adoption:v1` and
  `tooling/doctor/doctor.ts`. Run the command from that checkout.

## Command

```bash
# Preview planned writes and label changes.
bun tooling/setup-tracer/setup-tracer.ts --repo-root <target> --dry-run

# Apply and verify.
bun tooling/setup-tracer/setup-tracer.ts --repo-root <target>
```

The target must be the root of a Git worktree with a real `github.com` `origin`
remote. Nested directories, bare repositories, non-worktree targets, and
non-GitHub origin hosts are rejected before any write or label change. Managed
paths must be regular files inside the target worktree; symlinked path
components and hard-linked managed files are rejected. The command reads the
canonical contract from the tracer-workflow source, not from the target, so a
drifted target cannot redefine its own expected labels.

## What it writes

- `tracer-adoption:v1` — the canonical contract. An existing different contract
  is a conflict; the command does not overwrite it.
- `AGENTS.md` — a generated pointer block with the exact line
  `Label authority: tracer-adoption:v1` and links to `WORKFLOW.md` and
  `docs/agents/triage-labels.md`. Existing content is preserved.
- `WORKFLOW.md` — a generated pointer block with the exact line
  `setup-matt-pocock-skills`. Existing content is preserved.
- `docs/agents/triage-labels.md` — the canonical-to-actual label table plus the
  review-gate label table. An existing doc is verified by exact table rows, not
  overwritten; missing, wrong, or disagreeing duplicate rows are preserved and
  reported as conflicts.
- `.github/workflows/tracer-adoption.yml` — only when the target has no workflow
  files. It validates the contract, the two pointers, the triage doc, and the
  required labels. The generated file carries a `setup-tracer` ownership marker
  on its first line; only a file with that exact first line is refreshed. Any
  other existing file at that path is preserved and reported as an existing
  workflow.
- GitHub labels — every canonical label from the contract plus
  `gate:merge-candidate`, `gate:needs-fix`, `gate:needs-human`,
  `gate:blocked`, and `gate:ready`, using the same colors and descriptions as
  the gate workflow.
- `docs/agents/issue-tracker.md` — for a GitHub tracker doc, appends the current
  `## Wayfinding operations` section when it is missing. If the tracker doc is
  missing or non-GitHub, the command reports it as missing instead of guessing.

## AGENTS.md keep/prune rule

`AGENTS.md` is for what an agent cannot readily discover from the repository.
Before adding a line, ask whether an agent can learn it from `README`, code,
config, scripts, tests, or the directory tree. If yes, do not add it.

Keep only guidance that is all three:

1. non-discoverable from repository files alone;
2. operationally significant — it changes commands, outcomes, or safety;
3. actionable — specific enough to execute.

Prune generic best practices, directory summaries, dependency lists, rules a
linter or test already enforces, and stale instructions. When a problem recurs,
fix the tooling first; add an instruction only for the remaining non-discoverable
constraint. The generated block contains only the contract pointer and doc links.

## Verification

The command finishes by running:

```bash
bun tooling/doctor/doctor.ts --json --repo-root <target>
```

It reports target-scoped findings. Source-checkout findings such as local runtime
symlinks or launchd jobs are outside the target proof. A clean target proof has
no target-scoped error findings. Record the command, exit status, and target
findings in the handoff.

## Stop conditions

- The target is not the root of a Git worktree: stop before any write or label
  change.
- A managed path is a symlink, hard link, or non-regular file: stop before any
  write or label change.
- The target has no real `github.com` `origin`: stop before any write.
- An existing `tracer-adoption:v1`, `AGENTS.md` pointer, `WORKFLOW.md` pointer,
  or triage label row conflicts with the canonical contract: stop; do not
  overwrite.
- A label create fails: stop; rerun after fixing GitHub access.
- Target-scoped doctor findings remain: stop and report them.

## Idempotency

A conforming target produces no file writes and no label creates. Re-running
after a partial failure fills only the missing pieces. Generated blocks are
marker-delimited; do not hand-edit inside them.
