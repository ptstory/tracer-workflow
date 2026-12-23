# from-issue preflight

Deterministic Git preflight and evidence helper for the `from-issue` skill. It
implements the branch-before-edit and final-diff-evidence invariants with
argument-based Git invocation (`spawnSync("git", args)` with `shell: false`).

## Commands

```sh
bun tooling/from-issue-preflight/from-issue-preflight.ts preflight <repo> \
  --issue <n> [--branch <branch>] [--title <title>] [--remote origin] \
  [--allow-tracked-changes] [--json]

bun tooling/from-issue-preflight/from-issue-preflight.ts evidence <repo> \
  --issue <n> --base <ref> --default-branch <branch> [--head HEAD] [--json]
```

- `preflight` fetches and prunes the remote, resolves the repository's actual
  default branch from remote metadata, refuses tracked dirtiness unless
  `--allow-tracked-changes` authorizes an in-place continuation on the issue
  branch, and creates or resumes the issue branch from the current remote base
  before any implementation edit. It exits `1` with an actionable stop message
  when it refuses.
- `evidence` derives the head SHA and changed-file list from the committed final
  diff (`git diff --name-status <base>...<HEAD>`). Untracked tool, cache, and
  agent directories never appear in the changed-file list.

## Library

`tooling/from-issue-preflight/from-issue-preflight.ts` exports:

- `preflightRepository` and `fetchAndResolveBase` for fetch/prune, default
  branch resolution, tracked/untracked classification, and existing
  branch/PR detection.
- `ensureIssueBranch` for creating or resuming the issue branch from the
  current remote base while preserving unrelated work.
- `assertCommitTargetAllowed` and `commitExplicitPaths` for refusing direct
  default-branch commits and staging only explicit file paths.
- `generateEvidenceBundle`, `renderEvidenceSection`, and
  `regeneratePrBodyAfterHistoryChange` for final-diff evidence and PR body
  regeneration after rebase or conflict resolution. Evidence details carry the
  head SHA they were verified against; stale verification or test node IDs from
  a prior head are rejected until fresh evidence for the settled head is supplied.

Tests use temporary repositories with a bare remote and a non-`main` default
branch (`master`) and cover dirty tracked stops, interrupted continuations,
untracked tool folders, conflict resolution during rebase, and shell
metacharacters in paths and branch names.
