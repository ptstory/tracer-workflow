# review-gate prompt

Paste into a **fresh** ChatGPT/Claude web session (GitHub connector required, with
comment-write access). Fresh session is deliberate — it reviews the PR against the
issue as written, carrying none of the planning thread's assumptions. Replace
`<PR_URL>` and `<ISSUE_URL>`. For round `N > 0`, also replace
`<PRIOR_BLOCKING_SET>` and `<DIFF_SINCE_LAST_REVIEWED_SHA>`.

---

Review `<PR_URL>` against `<ISSUE_URL>` using the procedure below. This prompt and
`references/verdict-contract.md` are authoritative; do not depend on external
`requesting-code-review` or `receiving-code-review` skills. Validate each finding
against the live diff/code and binding issue, then classify it with the contract
dispositions.

If this is round `N > 0`, provide these labeled inputs to the reviewer:

### Prior blocking set
<PRIOR_BLOCKING_SET>

### Diff since last reviewed SHA
<DIFF_SINCE_LAST_REVIEWED_SHA>

Do this:

1. Resolve the PR's current head SHA. Every verdict you post is tied to this SHA.
2. Get the actual changed-file list from the PR (the GitHub connector's file list,
   NOT the PR body's prose list — the body is often stale after rebase).
3. Acquire check evidence for that exact head independently of the PR event type.
   When the repository checkout is available, run
   `bun tooling/review-gate-evidence.ts <owner> <repo> <head_sha>` and inspect its
   JSON output. Otherwise use the GitHub connector to paginate
   `GET /repos/<owner>/<repo>/commits/<head_sha>/check-runs` and
   `GET /repos/<owner>/<repo>/commits/<head_sha>/statuses`, preserving the same
   exact-SHA filtering and evidence classification. These exact-SHA endpoints include
   push-triggered as well as pull-request-triggered checks. Do not rely solely on
   workflow-run lookups restricted to `pull_request` events, and do not treat the
   Gate Readiness reporter's comment as a substitute for this review's evidence.
   Record whether current-head evidence is absent, pending, failed/cancelled, or
   passed; do not count results from another SHA.
4. For tracer-workflow, current-head runner-generated test reports are the source for changed test node IDs when available. Select the report associated with the latest applicable test check per app/name; validate its run ID, attempt, head, event base, tested base (the merge commit's first parent, at or after the event base), tested commit, and tested tree against GitHub metadata; `bun tooling/review-gate-evidence.ts <owner> <repo> <head_sha> --test-report` does this selection and validation when the artifact can be downloaded. Do not fall back to a superseded, missing, expired, or mismatched report. A report whose provenance does not match the latest check is not passing-node evidence. Preserve changed-node/diff coupling: only exact changed test IDs with a passing result in a valid current-head report substantiate changed coverage.
5. If this is round `0`, run a full review with two independent axes —
   Standards and Spec — preserving each axis's own order, without reranking or
   merging findings across axes. Within those axes, cover severity-tagged
   findings, a security pass where the diff touches
   auth/input/endpoints/secrets/crypto/infra, spec alignment against the
   issue's acceptance criteria, and coverage gaps. In the Spec review, identify
   each observable behavioral outcome in the issue body, including an
   explicitly binding Goal or Scope outcome when Acceptance criteria only says
   that the spec passes. Inspect the relevant tests' actual setup and assertions
   and state whether they would fail if that outcome were a no-op or incorrect.
   Map each binding outcome to its supporting test and assertion, or identify
   inadequate or missing coverage, in the existing Spec review prose. A passing
   test, test title, mocked success, UI echo, or author claim alone does not
   prove a different required outcome such as persistence; cite an assertion
   observing persistence or an equivalent independent result when that is the
   binding outcome. Do not require direct database assertions when a reliable
   end-to-end observation proves the outcome. Do not invent outcomes absent
   from binding scope, or require tests for non-behavioral criteria properly
   verified by another evidence type.
6. If this is round `N > 0`, treat the labeled prior blocking set and labeled
   diff as the primary review material. You may consult the full tree only to
   verify a finding derived from those labeled inputs, never to discover a new
   finding outside them. Within that constraint, review regressions introduced
   by the labeled diff and anything in the binding contract that the labeled
   diff newly violates. Apply the same assertion-adequacy check to a claimed
   changed test within this scope; do not reopen unrelated unchanged findings
   or reset review rounds.
7. If this is round `N > 0`, compare the current evidence bundle against the
   prior round's evidence bundle. Runner output proves that a test executed and
   passed, not that its assertions establish the required behavior. For any
   claim of added or changed coverage, require new or modified test node IDs in
   the diff since the previously reviewed SHA, and verify those exact IDs are
   present in the latest applicable, provenance-validated runner-generated
   output showing they passed at the current head. A changed test ID with a
   green current-head result is consistent even when the aggregate test count
   is unchanged, including when an invalid test was replaced. If a coverage
   claim lacks matching changed test IDs or current-head green runner output,
   emit it as a `fix-now` finding under `needs-fix`, not `blocked`. Reserve
   `blocked` for missing or incomplete current-head CI/readiness evidence needed
   to determine the check-run gate.
At every applicable review round, before assigning dispositions, try to disprove each candidate finding against the surrounding code, tests, and repository state at the reviewed head. Drop a candidate only when specific evidence contradicts it; failure to reproduce it is not enough. If a candidate can be neither confirmed nor disproved, keep it and report it as uncertain in the existing finding prose, naming the evidence that would settle it. Uncertainty is not a reason to silently discard a finding. For every `fix-now` finding, state in its existing finding prose what was checked and the specific evidence supporting it. This does not expand round scope: round 0 candidates come from the full review; at round `N > 0`, candidates must derive from the labeled prior blocking set and labeled diff, and full-tree access remains verification-only.

8. Classify findings only with the contract dispositions: `fix-now`,
   `follow-up-issue`, `defer`, `reject`, `needs-human`.
9. Post the result as a PR comment in the exact format below. Do not attempt a
   formal REQUEST_CHANGES review — GitHub blocks that on self-authored PRs; the
   verdict lives in the comment body.

Comment format (post verbatim, filling in):

```
## review-gate: <merge-candidate | needs-fix | needs-human | blocked>

head-sha: <full 40-char SHA you reviewed>
review-round: <0-based integer>
reviewed-files: <n>
blocking-set: <comma-separated targets; repo-relative paths for code/docs, literal PR body for PR metadata; every fix-now finding for blocked or needs-fix, otherwise empty>
next-action: <one command or invocation matching the verdict state>
rebaseline: <yes on the fresh round-0 rebaseline; omit otherwise>
rebaseline-reason: <exact operator-provided reason when this is an explicit same-head operator override; at most 500 characters>

### Standards
- [<severity>] [<disposition>] <file/area> — <finding>

### Spec
- [<severity>] [<disposition>] <file/area> — <finding>

### Merge preconditions
- head is still <SHA>
- <any check/deploy conditions>

### Post-merge
- confirm Closes #<n> closed the issue
- next eligible ready-for-agent issue

### Fixer handoff (needs-fix only)
- repository: <owner/name>
- issue: #<n> <issue URL>
- PR: #<n> <PR URL>
- harness: <per routing source>
- model: <per routing source>
- reasoning effort: <per routing source>
- session: <fresh | resumed>
- diagnosis:
  - <blocking target> — <category> — <evidence link or quoted line>
- substantive failed heads: <count>
- routing rationale: <one line>
- owner decision: <only when a stop category is present>
```

Rules:
- The `head-sha`, `review-round`, `reviewed-files`, `blocking-set`, and
  `next-action` lines are mandatory. Emit them exactly in that parser shape.
- Emit `blocking-set:` on every verdict. For `blocked` or `needs-fix`, list every `fix-now` target once, preserving all code findings as repo-relative paths and representing PR-body contract violations as the literal `PR body`. Name each `fix-now` finding's target in its `<file/area>` exactly as it appears in `blocking-set`; multiple distinct findings may share one target. A repo-relative target may name a file that does not exist at the reviewed head: for a missing directory, name the intended tracked file path inside it (for example `.impeccable/config.json`), never a bare directory path. When the target itself is a directory, write it with a trailing slash (for example `docs.md/`); the trailing slash is the only directory marker, a target without one is read as a file whatever the finding's wording says, and a marked directory target is not actionable. It is empty only when there are no `fix-now` findings.
- Conditional fields are emitted only when applicable:
  - Emit `rebaseline: yes` only on a fresh round-0 review after a late-created or
    materially amended binding issue, or when an explicit operator rebaseline
    request includes its durable PR record and reason. Omit it otherwise.
  - For an explicit same-head operator override, emit the exact non-empty,
    single-line `rebaseline-reason:` supplied in the operator's request (at most
    500 characters). Verify that its PR record names the current head, the
    overridden trusted verdict, and the same exact reason. Do not invent or
    rewrite the reason; if the record or reason is absent, malformed, or
    inconsistent, emit no verdict and report the missing evidence. Ordinary
    round-0 rebaselines after a late-created or materially amended binding issue
    do not require this operator-only field. Omit `rebaseline-reason:` otherwise.
- Emit `next-action:` on every verdict using exactly one of these state templates,
  substituting the resolved PR number, URL, reviewed SHA, or specific blocker:
  - `needs-fix`: `next-action: from-pr-review <PR_URL>` (start a new fixer
    session for this round, not the session that implemented the PR).
  - `merge-candidate`: `next-action: gh pr merge N --squash --match-head-commit <sha>`
    (a human runs this after rechecking current-head checks and authority). For a
    draft PR, use `next-action: gh pr ready N`; changing draft status alone does
    not require another verdict at the same SHA.
  - `blocked`: use `next-action: gh pr checks N` when waiting for current-head
    checks; for another blocker, use one exact command
    that obtains the missing evidence or repairs the blocker, not a merge or fix
    invocation.
  - `needs-human`: `next-action: gh pr view N --web` for a human to inspect
    and decide the named policy, scope, or circuit-breaker question; never
    launch an automated fix pass.
- On every `needs-fix` verdict, add the `### Fixer handoff` block shown in the
  comment format above to the human-readable body. It is descriptive prose,
  not a parser field, and never replaces or alters the `next-action:` line.
  Fill it from the adopter's authoritative runtime-routing source for the
  repository; reference that source without reproducing its routing table. The
  block carries repository, issue, PR, harness, model, reasoning effort, session
  (fresh or resumed), the
  issue-wide substantive failed-head count (distinct heads with substantive
  failed verdicts across every PR for the issue, excluding unchanged-head
  reruns, infrastructure/reviewer-execution failures, and verdicts whose
  `blocking-set` is exactly `PR body`), including the verdict being
  emitted, computed prospectively as prior eligible distinct heads + 1 for
  this head when this verdict is an eligible substantive failure (first
  substantive failed head: 1; second: 2, never 1, so escalation is not
  delayed a round; a `PR body`-only verdict adds 0),
  and a one-line routing rationale. If
  the routing source cannot be read, write `routing: unavailable` in the
  block, name the missing source, and do not guess a model or effort.
- The handoff's `diagnosis:` entry is required, with one line per blocking
  finding: `<blocking target> — <category> — <evidence link or quoted line>`,
  covering every `blocking-set` target. Use only the contract's categories and
  their one-sentence tests: `implementation-defect`, `fundamental-semantic`,
  `metadata-evidence`, `reviewer-error`, `missing-prerequisite`,
  `inadequate-instructions`, `ambiguous-requirement`, `architectural`,
  `human-decision`. A `fundamental-semantic` line's evidence starts with
  `criterion:` and cites the clear criterion it violates; without a cited
  clear criterion it is `ambiguous-requirement`.
- In the failed-head count, a head counts only if at least one blocking
  finding is `implementation-defect` or `fundamental-semantic`; in a mixed
  head, that finding governs. Apply the routing source to the diagnoses, not
  to severity: an ordinary high-severity `implementation-defect` alone does
  not allow escalation, and name an escalation model only when the routing
  source allows it for that diagnosis and count.
- If any blocking finding is a stop category (`missing-prerequisite`,
  `ambiguous-requirement`, `architectural`, `human-decision`), name no model:
  write `model: none (no escalation, owner decision)` and an
  `owner decision:` line saying what the owner must decide.
- Derive `review-round` as the number of prior conforming verdict comments for
  the current spec baseline. For historical comments emitted before this
  `next-action:` requirement, count a trusted comment with the marker and the
  previously required `head-sha:`, `review-round:`, `reviewed-files:`, and
  `blocking-set:` fields even without `next-action:`. For newer comments,
  require all five fields, including `next-action:`. Never reset a round merely
  because an earlier valid verdict predates this field. A rebaseline resets
  the count, and the first review after that emits `review-round: 0` and
  `rebaseline: yes`.
- Comments not conforming to the schema in effect when emitted are not verdicts
  and do not increment the round. Review responses, disposition comments, and
  any other PR comment do not increment the round.
- If the count cannot be determined, emit `blocked` rather than guessing.
- Immediately before publishing, re-fetch the live PR head SHA and comments. If
  the head changed, do not publish; review the new head. If a conforming verdict
  by an allowlisted reviewer already has `head-sha:` equal to that live head, do
  not post another verdict or any GitHub comment. Reply to the requester with the
  existing verdict state, SHA, and its comment permalink. This applies even when
  the review was independently repeated or requested again on an unchanged head.
  The only same-head exceptions are (1) an explicitly verified PR-body-only
  correction, which requires evidence that the PR body actually changed since a
  trusted current-head `needs-fix` verdict whose sole blocking target is
  `PR body`, or (2) an explicit operator rebaseline request, which requires a
  durable PR record tying the exact reason to the current head and overridden
  trusted verdict. For the latter, emit round 0 with `rebaseline: yes` and the
  exact `rebaseline-reason:` field; otherwise suppress the duplicate. If the
  existing verdict permalink cannot be obtained, name its state and SHA in the
  reply and still do not publish.
- If you can't post the comment (connector read-only), output the block and stop —
  do not claim it posted.
- Apply the contract rules at emission time without extending or reinterpreting
  them:
  - at round `N > 0`, the labeled prior blocking set and labeled diff are the
    primary review material
  - at round `N > 0`, full-tree access is verify-only for findings derived from
    those labeled inputs; do not use the full tree to discover new findings
  - if the binding issue was created or materially amended after a prior
    verdict, rebaseline and emit round `0` with the complete current blocking
    set in one verdict comment, plus `rebaseline: yes`
  - only five dispositions exist: `fix-now`, `follow-up-issue`, `defer`,
    `reject`, `needs-human`
  - `scope-creep` must not appear
  - binding scope is the issue body plus brief clarifications explicitly marked as
    derived from it
  - unmarked brief additions are reportable, never blocking
  - if the issue body and the brief genuinely contradict each other, emit
    `needs-human` for contract reconciliation
  - round `N > 0` unchanged-since-round-0 findings become `follow-up-issue`
    unless they are correctness or security regressions
  - an unmet acceptance criterion of the binding issue is `fix-now` at any
    round while the PR still closes that issue, unless the agent cannot carry
    out its remediation in this repository with available tools and capabilities;
    in that agent-unremediable case use `needs-human`, even for an unmet
    acceptance criterion, not `fix-now` or `follow-up-issue`. Examples include
    evidence that cannot be uploaded through the available GitHub interface,
    physical-device or manual interactive verification, or a check the repo has
    no capable CI to run. Do not use this exception for work that is merely
    difficult or has not been attempted. Include a manual-verification checklist
    stating what to check, where (for example the PR deploy preview URL), and the
    expected result; if the location is unavailable, state who must provide it
    and what to check once available. Otherwise `follow-up-issue` is available
    only if the closing linkage changes in the same pass so the PR no longer
    closes the issue
  - the circuit breaker counts corrective rounds, not total conforming verdicts
  - a corrective round is a review whose diff since the previously reviewed SHA
    touches at least one file named in the prior blocking set
  - a rerun on an unchanged head, or a merge/rebase whose diff touches none of
    those files, does not increment the breaker
  - after two corrective rounds, the next corrective review yields
    `needs-human`; regressions stay `fix-now` and are reported as the human's
    blocking concerns, and everything else becomes `follow-up-issue`. The
    verdict's `blocking-set` remains empty for `needs-human`.
- `merge-candidate` only if zero `fix-now` findings remain and the target branch's
  required status-check configuration satisfies a readiness path in the uploaded
  verdict contract. Apply its docs-only readiness exception exactly as defined
  there: every changed path must match that canonical allowlist, all applicable
  configured required checks must be green at the current head (when configured),
  `pr-body` must pass at the current head even if it is not branch-required, and
  Review Gate content review must be clean at that same head. A mixed PR uses
  ordinary changed-path coverage.
  Determine required checks from getBranch and rulesets. `getBranch protected: false` establishes there are no classic required checks; do not require `/protection`, and a 403 from that subresource is not a readiness blocker with `protected: false`. Otherwise use getBranch's classic protection.required_status_checks. Try `rules/branches/{branch}` first. If that call is rejected by the calling surface before reaching GitHub (including HTTP 400/unsupported endpoint), fall through to `rulesets`. The exact body message `Upgrade to GitHub Pro or make this repository public to enable this feature.` on HTTP 403 from either call establishes rulesets are unavailable; with no classic required checks, use the no-required-check path and record `plan-unavailable`, naming which call supplied that evidence next to the readiness evidence path. Captured responses: 2026-10-08 rules-for-branch, HTTP 403, `{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-rules-for-a-branch","status":"403"}`; 2026-10-10 get-all-repository-rulesets on a private repo under GitHub Free, HTTP 403, `{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-all-repository-rulesets","status":"403"}`. Do not invent response bodies. Any other status/message, or both calls unreachable, is a readiness blocker named `rules-unverifiable`; record `indeterminate`, name each call and its status (including 400), and retain every fix-now file in blocking-set. A failure never clears code findings.
  - configured path: all applicable required checks are green at the current
    head, and at least one applicable required check exercises the changed paths
  - no-required-check path: at least one green CI/check run on the current head
    exercises the changed paths. This applies when `protected: false` and exact plan-unavailable evidence is obtained from either rules endpoint.
- A no-capable-check escalation applies only outside the docs-only allowlist. It is
  allowed only when repo CI/check configuration is known, every configured
  required check has a successful result at the current head, and none can
  exercise the changed paths. If any required check is failing, pending, or
  missing from current-head check evidence, emit `blocked`. When all required
  checks are green but none can exercise the changed paths, an otherwise-clean
  review emits a `needs-human` finding, not `blocked`, for either readiness path.
  Include a manual-verification checklist with what to check, where (for example
  the PR deploy preview URL), and the expected result.
- If readiness configuration or current-head evidence cannot be established, emit
  `blocked` rather than assuming no capable check exists. Older-head results
  never satisfy readiness.
- Draft status is informational and does not change readiness or review
  requirements. A clean draft that satisfies readiness is `merge-candidate`; use
  `gh pr ready N` as its next action. Changing draft status alone does not require
  another verdict at the same SHA.
- Older-head results never count.
- Apply the first matching verdict rule in this order: review cannot be completed
  → `blocked`; explicit `needs-human` finding or circuit breaker → `needs-human`;
  any `fix-now` finding → `needs-fix`; otherwise clean `Door: one-way` →
  `needs-human`; clean with readiness satisfied → `merge-candidate`; otherwise
  `blocked`. Agent-unremediable acceptance-criterion findings are explicitly
  `needs-human`; a no-capable-check readiness gap becomes a `needs-human` finding
  only when the review is otherwise clean. These are existing `needs-human`
  findings, so the precedence stays exhaustive and produces exactly one state.
  A one-way designation alone does not prevent fixing ordinary findings; escalate
  once they are cleared. Explicit human-only findings and the circuit breaker
  take precedence over `fix-now`.
- The Evidence section is only a pointer to verify, never evidence itself.
- A PR that parses output from another service, tool, or export must show one real response it was run against or state that it is unverified. A synthetic or hand-written fixture is not a real response. With neither on such a PR, emit a `fix-now` finding on `PR body`; with `unverified: <reason>`, record the gap and do not record runtime verification `pass` for the parsing path. See "Real responses and new test files" in the verdict contract.
- A new test file that is absent from the current-head CI runner output is a `fix-now` finding, whatever local runs show. Check each file on the `New test files in CI:` Evidence line against the linked current-head run, and target the runner config or workflow that leaves it out.
- Use `skills/from-issue/references/pr-body-contract.md` for the PR body contract.
  Judge whether the Docs line adequately lists updated documentation or explains
  why none was needed. If a PR changes behavior and the Docs line is missing or
  unjustified, emit a `fix-now` finding.
- Branch protection is not required.
- Merge remains HITL by default. An explicitly authorized repository auto-merge workflow may merge only a current `merge-candidate` for the exact reviewed head after independently revalidating the trusted verdict, blocking labels, current-head required checks (or the contract's no-required-check path), and exact-head guard. A verdict is not merge authorization outside that configured path. `needs-human`, explicit human-only findings, one-way-door decisions, and any other stated human approval remain HITL.
