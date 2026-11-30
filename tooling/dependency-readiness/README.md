# Native dependency migration

`native-dependencies.ts` migrates recognized `## Blocked by` declarations on open issues into GitHub's native issue dependency edges. It inspects the full repository graph, reports ambiguous, missing, cross-repository, and cyclic declarations, and leaves existing native edges intact.

Run from the repository root with Bun and an authenticated `gh` CLI session. The default mode is read-only and prints a JSON plan:

```sh
bun tooling/dependency-readiness/native-dependencies.ts --repo OWNER/REPOSITORY
```

`GITHUB_REPOSITORY` can supply `OWNER/REPOSITORY` instead of `--repo`:

```sh
GITHUB_REPOSITORY=OWNER/REPOSITORY bun tooling/dependency-readiness/native-dependencies.ts
```

To create only missing edges after reviewing the dry-run output, pass `--apply`:

```sh
bun tooling/dependency-readiness/native-dependencies.ts --repo OWNER/REPOSITORY --apply
```

The legacy `blocked` label is preserved by default. Remove it only after verified native-edge readback by explicitly adding `--remove-blocked-labels` with `--apply`:

```sh
bun tooling/dependency-readiness/native-dependencies.ts --repo OWNER/REPOSITORY --apply --remove-blocked-labels
```

Apply mode exits nonzero if an edge write, label removal, or readback verification fails. Inspect the JSON diagnostics and rerun after correcting the reported problem. A successful rerun preserves existing edges and skips already migrated dependencies. The helper does not rewrite issue descriptions or run automatically in CI; do not point apply mode at a live repository without authorization for those GitHub mutations.
