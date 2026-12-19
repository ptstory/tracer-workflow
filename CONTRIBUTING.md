# Contributing

Thanks for considering a contribution. This repository uses an issue-backed,
PR-mediated workflow: GitHub issues, pull requests, commits, comments, and
check runs are the durable coordination layer. The workflow contract lives in
[`WORKFLOW.md`](./WORKFLOW.md); repo-specific commands and constraints live in
[`AGENTS.md`](./AGENTS.md) and [`.agents/repo-context.md`](./.agents/repo-context.md).
Read those before opening a pull request.

## How work flows

1. **Start from an issue.** Open or pick a GitHub issue first (use the issue
   template in `.github/ISSUE_TEMPLATE/`). Work is one issue per branch and
   one PR per issue. Do not commit directly to `main`.
2. **Work on a branch named for the issue**, for example
   `175-add-community-health-files`.
3. **Keep the slice small.** Only change what the issue asks for. If the work
   turns out to need more than one PR, stop and propose a split on the issue
   instead of widening the PR.
4. **Open a PR that closes the issue** with `Closes #<n>` and an evidence
   bundle (see below). Merge stays manual; opening a PR does not merge it.

## Development setup

Baseline tools are `bun`, authenticated `gh`, and `git`.

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
```

`bun test` runs the Bun test suite and `bun run typecheck` runs the
TypeScript check. Run both before opening a PR, and again after any fix.

## Evidence bundle

Every PR body must follow the PR-body contract in
[`skills/from-issue/references/pr-body-contract.md`](./skills/from-issue/references/pr-body-contract.md):
exact section order, a visual Summary (not prose alone), an Evidence section
anchored to the PR head SHA with the commands you ran and their results, a
Merge Danger section, and a Docs section.

Rules that reviewers check:

- Test counts and node IDs come from machine-readable runner output, not
  hand-counted prose.
- Local green output does not replace current-head CI. Evidence from older
  head SHAs never counts; after every push, regenerate the Evidence section
  for the new head SHA.
- If your change adds a test file, name it on the `New test files in CI:`
  Evidence line with a link to the current-head CI run whose runner output
  shows it executed.
- If your change parses output from another service, tool, or export, include
  a `Real response:` line pointing to one real captured response, or state
  `unverified: <reason>`.

## Pull request checklist

- The PR closes exactly one governing issue.
- `bun test` and `bun run typecheck` pass locally.
- The Evidence section names the current head SHA and the exact commands run.
- Generated artifacts (coverage, build output, local state) are not committed.
- No secrets, tokens, or personal paths are included; see `SECURITY.md` for
  reporting a vulnerability privately instead of opening a public issue.

## Code of conduct

Participation in this project is governed by the
[Contributor Covenant](./CODE_OF_CONDUCT.md). Report unacceptable behavior to
the maintainers via GitHub as described there; do not open a public issue for
conduct reports.

## Questions

Open an issue using the issue template. For security reports, follow
[`SECURITY.md`](./SECURITY.md) instead of opening a public issue.
