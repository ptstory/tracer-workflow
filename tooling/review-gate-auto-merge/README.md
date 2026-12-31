# Review Gate auto-merge workflow

This workflow is enabled only in a repository that explicitly calls it. Its native Tracer triggers remain supported. The reusable entry point runs the same reviewed implementation checked out from the exact `job.workflow_sha` and `job.workflow_repository` for the reusable workflow. Native Tracer events fall back to their own repository and event commit. Neither path checks out caller PR code or an event-selected implementation ref. The caller must itself be protected and trusted to invoke the workflow.

A caller sends its repository, PR number, original source-event name, and JSON event payload. The implementation validates that the event repository and exactly one PR identity agree with those inputs, then resolves every GitHub operation against the caller repository and verifies the live PR/head before acting. Missing, malformed, unsupported, or inconsistent inputs stop before any merge. For `workflow_run`, `check_run`, and `status`, the source event SHA must also match the live PR head before merge. Caller code must not synthesize or rewrite these values from an untrusted PR checkout.

## Non-deploying caller template

Copy this example into a protected caller repository only as a separately authorized deployment. Pin the reusable workflow to a reviewed full 40-character Tracer commit SHA; do not use a branch or tag. This example is documentation only and does not install or enable any consumer.

```yaml
name: Review Gate Auto Merge

on:
  workflow_run:
    workflows: [CI, Gate Labels, Gate Readiness Reevaluate]
    types: [completed]
  issue_comment:
    types: [created, edited]
  check_run:
    types: [completed]
  status:
  repository_dispatch:
    types: [review-gate-readiness-completed]

permissions:
  actions: read
  checks: read
  contents: read
  issues: write
  pull-requests: write
  statuses: read

jobs:
  review-gate-auto-merge:
    if: >-
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '## review-gate:')) ||
      (github.event_name == 'workflow_run' && contains(fromJSON('["CI", "Gate Labels", "Gate Readiness Reevaluate"]'), github.event.workflow_run.name)) ||
      (github.event_name == 'check_run' && github.event.action == 'completed') ||
      (github.event_name == 'repository_dispatch' && github.event.action == 'review-gate-readiness-completed')
    concurrency:
      group: review-gate-auto-merge-${{ github.event.issue.number || github.event.client_payload.pull_request_number || github.event.workflow_run.pull_requests[0].number || github.event.check_run.pull_requests[0].number || github.event.workflow_run.head_sha || github.event.check_run.head_sha || github.run_id }}
      cancel-in-progress: false
    uses: ptstory/tracer-workflow/.github/workflows/review-gate-auto-merge.yml@<reviewed-40-character-tracer-commit-sha>
    with:
      caller-repository: ${{ github.repository }}
      pull-request-number: ${{ github.event.issue.number || github.event.client_payload.pull_request_number || github.event.workflow_run.pull_requests[0].number || github.event.check_run.pull_requests[0].number || needs.resolve-status-pr.outputs.pr-number }}
      source-event-name: ${{ github.event_name }}
      source-event-payload: ${{ toJSON(github.event) }}
      reviewer-logins: ${{ vars.TRACER_REVIEWER_LOGINS }}
    secrets:
      TRACER_MERGE_TOKEN: ${{ secrets.TRACER_MERGE_TOKEN }}
```

For a caller using `status`, resolve the PR in a separate trusted job before calling this workflow:

```yaml
jobs:
  resolve-status-pr:
    if: github.event_name == 'status'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    outputs:
      pr-number: ${{ steps.resolve.outputs.pr-number }}
    steps:
      - id: resolve
        env:
          GH_TOKEN: ${{ github.token }}
          REPOSITORY: ${{ github.repository }}
          EVENT_SHA: ${{ github.event.sha }}
        run: |
          set -euo pipefail
          matches="$(gh api --paginate "repos/$REPOSITORY/commits/$EVENT_SHA/pulls?per_page=100" | jq -s --arg sha "$EVENT_SHA" '[.[][] | select(.state == "open" and .head.sha == $sha)]')"
          count="$(printf '%s' "$matches" | jq 'length')"
          if [ "$count" -ne 1 ]; then
            printf 'status event must resolve to exactly one open PR at its SHA\n' >&2
            exit 1
          fi
          printf 'pr-number=%s\n' "$(printf '%s' "$matches" | jq -r '.[0].number')" >> "$GITHUB_OUTPUT"
  review-gate-auto-merge:
    needs: resolve-status-pr
    if: github.event_name != 'status' || needs.resolve-status-pr.outputs.pr-number != ''
```

The reusable workflow independently confirms exactly one matching open PR and checks its number against the caller input. Do not forward unsupported pull request event payloads as evidence. The current Tracer native entry point retains its native `status` trigger.

## Deployment checklist

- Keep all consumer workflows disabled until the relevant owner authorizes installation. No token, repository setting, workflow file, or consumer is changed by this Tracer PR.
- Pin the reusable workflow to a reviewed full commit SHA. The implementation checkout uses the called workflow's `job.workflow_repository` and `job.workflow_sha`, so it cannot select a separate event-provided ref. Review caller workflow changes and protect the caller default branch, workflow files, secrets, variables, and required checks.
- Configure caller-side Gate Readiness, Gate Labels, and Gate Readiness Reevaluate so readiness comments/labels and the authenticated readiness-completed dispatch are current before evaluation. Preserve the canonical no-required-check rule: only docs-only files with a successful exact-head GitHub Actions `pr-body` run are eligible.
- Set `TRACER_REVIEWER_LOGINS` in the caller repository to its complete trusted reviewer login list. The caller must provision it deliberately; no Tracer repository variable is inherited.
- Provision `TRACER_MERGE_TOKEN` only by the caller repository owner, scoped to that single repository, with exactly the permissions below. Never place a token value in a workflow input, payload, log, or artifact.
- Verify the caller's branch protection, readiness and check configuration and all workflow triggers before separately enabling a narrowly scoped canary. Do not treat this template as approval to enable a consumer.
- Any absent or conflicting caller identity, stale head/verdict/readiness, unavailable trusted code, or unavailable authority/check evidence must stop without merge.

## Required repository secret

Configure `TRACER_MERGE_TOKEN` as a fine-grained personal access token scoped to the caller repository, with exactly these required permissions:

- **Administration: read**, to retrieve the base branch's protection and required status-check configuration.
- **Contents: read and write**, so the squash merge can trigger push workflows on the caller's default branch.
- **Pull requests: read and write**, to inspect and merge the guarded PR.

The workflow uses this secret for both the required-check configuration lookup and the merge. If it is missing, or GitHub denies the configuration lookup, the workflow fails closed and posts a stop comment. It never falls back to
`GITHUB_TOKEN` for either operation. The workflow's `GITHUB_TOKEN` is limited to PR/check reads and stop or completion comments.

## Readiness behavior

When required checks are configured, every applicable check must be successful on the exact current PR head. If no required checks are configured, the workflow allows only changes where every live GitHub PR file path is in the canonical docs-only set (`README.md`, `RUNTIME.md`, `STACK.md`, or `docs/**`) and the current-head GitHub Actions `pr-body` check succeeded. PR-body test-node names are not used as coverage evidence. Any other changed path, missing or failing check, unverifiable, or stale condition stops the merge. The workflow rereads verdict, PR state, labels, linked issue authorization, and checks before merge, then uses `--match-head-commit` to prevent merging a different head.
