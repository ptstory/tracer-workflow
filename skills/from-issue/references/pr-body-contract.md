# PR body contract

Source: `mattpocock/skills/skills/in-progress/pr/SKILL.md` at commit `c55ee46073ed923f86ce59a5eb3b6d895095d1b7` (fetched from `raw.githubusercontent.com`). Adapted for Tracer's issue-backed evidence and review gate.

Draft state is governed by WORKFLOW.md rule 5 (draft means stopped): a finished PR is opened ready for review, and a stopped one stays a draft with one PR comment naming the stop condition and the single next action. If a target repo's contributing rules require drafts, note that exception in the PR body.

Use this exact section order for the PR body, with no preamble before the closing reference:

```markdown
Closes #<n>

## Summary

<visual summary: pseudocode block, call tree, component tree, shallow file tree, Mermaid diagram, or diff sketch; optionally one sentence of text; prose alone does not satisfy Summary>

## Evidence

- Head SHA: <full 40-character PR head SHA>
- Brief written against: <SHA from the brief, or 'none recorded'>
- Changed files (final diff): <paths and statuses derived from the final PR diff; regenerate after every rebase or conflict resolution>
- Test node IDs exercising changed paths: <IDs and counts copied from machine-readable runner output; if none, state no test exercises the change>
- Verification: <link to CI run for this head, or literal command and exit status; include relevant runner output>
- Before / after: <failing and passing output, screenshots, or "not applicable" with reason>
- Real response: <only when the change parses output from another service, tool, or export: repo path or https link to one real captured response the change was run against, or 'unverified: <reason>'>
- New test files in CI: <each added, renamed, or copied test file and the current-head CI run whose runner output shows it executed, or 'none added'>

## Merge Danger

Door: one-way|two-way

Blast Radius: <free-text scope and potential ramifications>

## Docs

<list the docs updated, or one line explaining why no docs were needed>
```

Replace `Door: one-way|two-way` with exactly one of `Door: one-way` or `Door: two-way` on its own line. A one-way door is destructive or difficult to reverse; a two-way door is cheap to roll back. Explain relevant rollback constraints and impacts in Blast Radius, without constraining it to a one-word label.

Bind `Closes #<n>` to the governing issue, not a related issue. A successful PR-body check resolves the live GitHub `closingIssuesReferences` connection and verifies one open, same-repository issue with matching body number; do not use multiple closing keywords, foreign repositories, URLs for PR numbers, or closed/missing issues. Avoid closing a parent issue when only a child slice is implemented. For partial or stopped drafts, use only `Refs #<n>` without any closing keyword and keep the PR a draft; the validator does not grant an exception based on draft status. Review Gate must compare the live issue body and derived Agent Brief with the actual diff before a merge-candidate verdict. Summary must be a visual: a pseudocode block, call tree, component tree, shallow file tree, Mermaid diagram, or diff sketch, optionally with one sentence of text. Prose alone does not satisfy Summary. In Docs, list the documentation updated or give one line explaining why none was needed; a bare "none" is not a justification.

For a narrowly claimed exception, add one `tracer-exception: v1` block with category, reason, inspectable evidence, and a trusted authorization/verification record. The Review Gate independently compares the real diff and accessible approval/record with the category; author claims, filenames, or inaccessible/stale records never exempt a PR. Material workflow, API, security, or policy edits are never `trivial-docs`; an exception never grants merge authorization.

The `Changed files (final diff):` line is derived from the actual final PR diff (`git diff --name-status <base>...<head>`) after all rebases, conflict resolution, fixes, and amends. It must match the final PR diff rather than a pre-rebase, pre-conflict, or locally inferred list, and must never include unrelated untracked tool, cache, or agent directories. Regenerate the evidence bundle and PR body from the final branch state after any rebase, conflict resolution, or head-changing push.

Evidence is a pointer to verification, not proof by assertion. Generate test counts and node IDs mechanically from machine-readable runner output (for example Vitest JSON reporter output, Bun JUnit output, or Playwright `--list`); do not manually author or infer them. List only the runner-reported test node IDs that exercise changed paths, plus the current-head CI run link or exact local command and output. For tracer-workflow, current-head CI runner evidence is the expected source for test counts and node IDs when available. CI publishes a runner-generated Bun JUnit artifact from the existing single test invocation; select it only through the latest applicable test check per app/name and validate that its run ID, attempt, PR head, event base, tested base (the checked-out merge commit's first parent), checked-out commit, checked-out tree, head tree, and tested-base tree match trusted GitHub metadata, and that GitHub shows the tested base at or after the event base. Reject reports whose head, run attempt, or checked-out tree provenance does not match the latest current-head test check; a superseded, missing, expired, or mismatched report cannot prove passing node IDs, and there is no fallback to an older report. Reviewer-local execution and hand-copied IDs do not replace available current-head CI evidence. In repositories that publish no runner report, or when the current-head CI report is unavailable, the exact local command and its runner output remain acceptable evidence. If no test exercises the change (docs-only, config-only), state that in one line instead of listing the suite. A runner-reported full-suite count may appear as one line, never as an enumerated list. For multiple verification steps, list each separately. State the head SHA so evidence can be checked against the final diff; after every push, capture the new head SHA, regenerate the complete Evidence bundle, and update the PR body before checking readiness. Also regenerate after a rebase or conflict resolution. Do not make coverage claims in prose; the Test node IDs line is the only coverage statement. For added or changed coverage, include runner output proving those exact IDs passed at the current head. Include before/after evidence when applicable, especially for behavior fixes or visual changes, and explain when it is not applicable. Reviewers must open the linked run or verify the command and result against the current head; the PR body itself is never the evidence.

Include `Real response:` when the change parses output produced by another service, tool, or export, such as an API response, CLI output, an export file, or a log. Point to one real captured response the change was run against, committed to the repo or linked, and say how it was captured and that secrets and personal data were removed. A synthetic or hand-written fixture is not a real response. When no real response has been run, write `unverified: <reason>` so the reviewer and the reader know the parser has only met fixtures. The `pr-body` check rejects an empty value, a bare `unverified`, and a value that starts with neither a path nor a link.

Include `New test files in CI:` whenever the PR adds, renames, or copies a test file. Name each file and link the current-head CI run whose runner output shows it executed. A local run does not show that CI collects the file. Runner config such as an include list can leave a new file out while every check stays green. The `pr-body` check reads the PR's file list and fails when an added, renamed, or copied test file is not named on this line or the line has no link. It cannot read the CI log, so the reviewer confirms that each named file appears there.
