# Issue/PR closure audit

`bun tooling/issue-pr-audit/issue-pr-audit.ts --repo <owner/repo> --pr <number>` performs a read-only audit from the live PR, default-branch, closing-reference, issue, and PR-comment APIs. It emits JSON with `pass`, `fail`, `unverifiable`, or `pending`, the PR and issue URLs, and a reason. Exit status is 1 for `fail` or `unverifiable`, and 0 for `pass` or `pending`.

For merged PRs, a default-branch merge passes only after the single intended issue is observed closed. An open issue within 24 hours of merge is `pending`; after that propagation window it is `fail`. A non-default-branch merge is `pending`, since it does not establish default-branch closure. Missing/invalid API evidence is `unverifiable`; extra or foreign closing targets and a PR masquerading as an issue are `fail`.

For a closed-unmerged PR, one durable issue comment must have the heading `## Superseded PR disposition` and exactly one line `successor-pr: https://github.com/<owner>/<repo>/pull/<number>` or `follow-up-issue: https://github.com/<owner>/<repo>/issues/<number>`. The referenced artifact must exist, and the original tracking issue must remain open. The audit never changes issue or PR state.

The CLI uses authenticated `gh` read operations only. Deterministic mocked cases run with `bun test tooling/issue-pr-audit/issue-pr-audit.test.ts`.
