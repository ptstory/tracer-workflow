# review-gate verdict contract

The contract between the review writer (fresh web session) and the readers of the
verdict (the poller and any automated fix pass). GitHub is the bus; this file is
the canonical message contract on it.

## Verdict marker and required fields

A gate verdict is a PR comment whose body starts with:

```
## review-gate: <state>
```

`<state>` ∈ `merge-candidate | needs-fix | needs-human | blocked`. Any PR comment
without this exact prefix is not a verdict and is ignored. A verdict is valid only
when its GitHub comment author is in the configured `TRACER_REVIEWER_LOGINS`
comma-separated reviewer allowlist. Readers fail closed if it is unset and report
header-matching comments from other authors as ignored.

Required fields immediately below the marker:

- `head-sha:` — full 40-character commit SHA
- `review-round:` — integer, 0-based
- `reviewed-files:` — integer
- `blocking-set:` — comma-separated distinct targets for every `fix-now`
  finding; use repo-relative file paths for code/document findings and the literal
  `PR body` for PR-body contract violations, which are fixed in PR metadata rather
  than a repository file. A repository-relative target may name a file that does
  not exist at the reviewed head; for a missing directory, name at least one
  intended tracked file path inside it (for example `.impeccable/config.json` for
  a missing `.impeccable/` directory), never a bare directory path. When a
  finding's target is itself a directory, write it with a trailing slash (for
  example `docs.md/`): the trailing slash is the only directory marker, a target
  without one is read as a file path whatever the finding's wording says, and a
  marked directory target is not actionable. Required for `blocked` and `needs-fix` when such findings exist, and
  empty only when there are no `fix-now` findings.
- `next-action:` — one concrete copy-pasteable command or invocation for the
  verdict state; never empty on newly emitted verdicts. Historical verdicts
  emitted before this field was required remain valid without it for round
  history and circuit-breaker derivation. Readers that do not yet parse this
  field remain compatible until the follow-up enforcement change lands.

Conditional marker immediately below the required fields:

- `rebaseline:` — literal `yes` on a fresh round-0 verdict after a late-created
  or materially amended binding issue, or on an explicit operator override of a
  trusted verdict at the same head; omitted otherwise
- `rebaseline-reason:` — exact non-empty single-line operator-provided reason,
  at most 500 characters, required only for an explicit same-head operator
  override and omitted for an ordinary issue-scope rebaseline

A newly emitted comment missing any required field is not a verdict and readers
ignore it. Historical comments are judged by the schema in effect when they
were emitted; later schema changes do not invalidate prior verdicts. The
operator-only reason requirement does not apply to automatic round-0 issue-scope
rebaselines on either new or unchanged heads.

## Comment-only, no ref mutation

The reviewer posts comments. It never pushes, merges, edits refs, or changes
labels. GitHub blocks a formal REQUEST_CHANGES review on a self-authored PR anyway,
so the state lives in comment text, not in `reviewDecision`. Do not read
`gh pr view --json reviewDecision` for the verdict — read the comment body.

Before publishing, re-fetch the live PR head and comments. A conforming verdict
from an allowlisted reviewer for the live head suppresses any second verdict or
GitHub comment for that head. Reply to the requester with the existing verdict's
state, SHA, and permalink instead. If the permalink is unavailable, identify the
verdict by state and SHA and still do not publish. Re-review requests, including
repeated `@review-gate` triggers, do not override this guard. The same-head
exceptions are a verified PR-body-only correction, which requires an actual PR
body change since a trusted current-head `needs-fix` verdict whose sole blocking
target is `PR body`, and an explicit operator rebaseline request, which requires
a durable PR record naming the exact reason, current head, and overridden trusted
verdict. The operator override emits round 0 with `rebaseline: yes` and the
exact `rebaseline-reason:` field. An automatic rebaseline for a late-created or
materially amended issue emits round 0 with `rebaseline: yes`, without requiring
the operator-only reason. If the head changes during the final re-fetch, publish
nothing and restart against the new head.
These safeguards do not change the append-only rule for a newly valid verdict
on a new head.

## Next action by verdict state

Use one state-specific `next-action:` template per verdict, with real PR
references and the reviewed SHA substituted:

- `needs-fix`: `next-action: from-pr-review <PR_URL>` in a new fixer session
  for this round, never the implementing session.
- `merge-candidate`: `next-action: gh pr merge N --squash --match-head-commit <sha>`
  for a human to run after confirming current-head checks and authority. If the PR
  is draft, `next-action: gh pr ready N` instead; changing draft status alone does
  not require another verdict at the same SHA.
- `blocked`: `next-action: gh pr checks N`
  if current-head checks are pending; otherwise use one exact command to
  inspect or resolve the named blocker.
- `needs-human`: `next-action: gh pr view N --web` so a human can make the
  named decision. Never send an automated fixer to this state.

### Fixer handoff (`needs-fix` only)

Every `needs-fix` verdict comment also carries, in its human-readable body, a
handoff block the operator can launch the fixer from without looking anything
up. This block is descriptive prose, not a parser field: it adds no required
field below the marker, and readers ignore its contents. The `next-action:`
line above stays exactly as templated.

```
### Fixer handoff
- repository: <owner/name>
- issue: #<n> <issue URL>
- PR: #<n> <PR URL>
- harness: <harness that should run the fixer, per the routing source>
- model: <executor model, per the routing source>
- reasoning effort: <effort, per the routing source>
- session: <fresh | resumed>
- diagnosis:
  - <blocking target> — <category> — <evidence link or quoted line>
- substantive failed heads: <count>
- routing rationale: <one line>
- owner decision: <only when a stop category is present>
```

Apply the adopter's authoritative runtime-routing source for each repository.
This contract references that source without reproducing its values: no routing
table, threshold, harness, model, or default effort is copied into this
repository. If the adopter's routing source cannot be read, say
`routing: unavailable` in the block, identify the missing source, and do not
guess a harness, model, or effort; fill in independent fields where possible.

The failed-head count is issue-wide across every PR for the issue: the number
of distinct heads with substantive failed verdicts in the trusted verdict
history, **including the verdict being emitted**. The handoff is written
before this verdict exists in that history, so compute the count
prospectively: take the prior eligible distinct heads and add this head
once if this verdict is an eligible substantive failure, giving
`prior eligible distinct heads + 1` (a first substantive failed head
counts 1; a second counts 2, never 1, so escalation is not delayed a
round). It excludes reruns of unchanged heads, infrastructure and
reviewer-execution failures, and verdicts whose `blocking-set` is exactly
`PR body`; a PR-body-only verdict being emitted adds 0. State the count
and a one-line routing rationale that names the rule the routing source
supplied for this round.

The `diagnosis:` entry is required. It holds one line per blocking finding,
in the form `<blocking target> — <category> — <evidence link or quoted line>`,
where the target is spelled exactly as in `blocking-set` and every
`blocking-set` target has at least one line. Each category comes from this
list, and its test is the one sentence beside it:

- `implementation-defect`: the code or tests at this head do not do what a
  clear requirement asks, and the fixer can correct that in this repository.
- `fundamental-semantic`: the change breaks a semantic, canonical-identity,
  cross-system integration or contract property that a clear criterion states.
  Its evidence starts with `criterion:` and quotes or links that criterion;
  without a cited clear criterion it is `ambiguous-requirement`.
- `metadata-evidence`: only the PR body, evidence bundle, links or other
  metadata are wrong or missing, and the change itself is not at fault.
- `reviewer-error`: the failure comes from the review itself, such as a
  misread requirement, a wrong earlier finding or broken review tooling, not
  from the change.
- `missing-prerequisite`: the fix needs something outside this PR that does
  not exist yet and the fixer cannot create, such as an unmerged dependency,
  access, data or configuration.
- `inadequate-instructions`: the issue, brief or handoff did not give the
  fixer what it needed, and a clearer instruction, not a stronger model, would
  fix it.
- `ambiguous-requirement`: the criterion the finding relies on is unclear,
  contradictory or amended, so a correct fix cannot be read from the binding
  scope.
- `architectural`: a correct fix needs a design or structural change beyond
  this PR's scope.
- `human-decision`: the fix needs a product, policy, scope or authority
  decision that only the owner can make.

The diagnosis decides the count. A head counts only if at least one blocking
finding is `implementation-defect` or `fundamental-semantic`; when findings are
mixed, such a finding governs. The exclusions above still apply. Apply the
adopter's routing source to the diagnoses, not to severity alone: an ordinary
high-severity `implementation-defect` does not by itself allow escalation, and
the handoff names an escalation model only when the routing source allows
escalation for that diagnosis and count.

If any blocking finding is a stop category (`missing-prerequisite`,
`ambiguous-requirement`, `architectural`, `human-decision`), the handoff names no
model: it writes `model: none (no escalation, owner decision)` and adds an
`owner decision:` line saying what the owner must decide before another fix
pass. Worked cases are in `verdict-examples.md` under "Fixer handoff diagnosis
cases".

## Verdict comments are append-only

Verdict comments are append-only. Do not edit a prior gate comment in place,
including to repair malformed fields or missing lines. If a verdict comment is
malformed, post a new verdict comment; round derivation depends on the count and
order of conforming verdict comments.

## SHA-staleness rule (load-bearing)

The comment carries a `head-sha:` line. A verdict is valid **only** while that SHA
equals the PR's current head. The moment anyone pushes, every prior verdict is
void — its SHA no longer matches head.

The reader MUST compare `head-sha` in the latest verdict against
`gh pr view <n> --json headRefOid`. Mismatch → treat as no valid verdict, do
nothing. This is what prevents acting on a `merge-candidate` that was true three
commits ago.

## Binding scope

Before evaluating scope, resolve the governing issue from GitHub's live PR `closingIssuesReferences` connection and verify the body target, repository, issue identity, and open state. A missing, ambiguous, foreign-repository, stale, or unavailable target is `blocked`; a manually linked issue or supplied URL alone does not establish binding. Read the live issue body and its durable `Agent Brief` comments. Compare the issue's observable acceptance criteria with the actual changed-file list and complete diff. A parent, epic, unrelated issue, or partially satisfied issue cannot remain an auto-closing target. If the body and derived brief contradict, use `needs-human`; do not select the broader scope. Exceptions require independent trusted evidence and never authorize merge. This fails closed unless there is exactly one open issue target and `merge-candidate` cannot follow unavailable identity evidence.


The binding contract for a PR is:

1. the originating issue body, plus
2. any clarification in the durable agent brief that is explicitly marked as
   derived from the issue body.

Requirements that first appear in the agent brief and are not marked as derived
are non-binding. The reviewer may report them, but they cannot carry `fix-now`
and cannot block merge.

If the issue body and the brief genuinely contradict each other — as opposed to
the brief merely adding — the verdict is `needs-human` for contract
reconciliation. The reviewer does not resolve that contradiction by choosing the
larger scope.

If the binding issue is created or materially amended after a verdict has
already been emitted, the next review is a re-baselined round 0 against the new
spec. That review emits the complete current blocking set in one verdict
comment, carries `rebaseline: yes`, and later round numbers derive from
verdicts emitted after that rebaseline.

## Review rounds

Round 0 is the first review of a PR for the current spec baseline: full review
against the binding contract.

Round `N > 0` reviews:

- the previously reported blocking findings,
- the diff since the previously reviewed head SHA,
- regressions introduced by that diff, and
- anything in the binding contract the diff newly violates.

Derive `review-round` as follows:

- `review-round` equals the number of prior conforming verdict comments on the
  PR for the current spec baseline. Count trusted historical comments emitted
  before `next-action:` became required when they carry the marker and the
  previously required `head-sha:`, `review-round:`, `reviewed-files:`, and
  `blocking-set:` fields, even if `next-action:` is absent. Count later comments
  only when all five fields are present. Preserve these earlier rounds when
  applying the stale-finding rule and counting corrective rounds for the
  circuit breaker; the schema change alone is not a rebaseline.
- The first review of a PR therefore emits `review-round: 0`.
- Comments missing the marker or a field required at the time of emission are
  not verdicts and do not increment the round. Only an explicit same-head
  operator override requires its exact `rebaseline-reason:` field; automatic
  issue-scope rebaselines remain valid without it.
- Review responses, disposition comments, and any other PR comment do not
  increment the round.
- A rebaseline caused by a late-created or materially amended binding issue
  resets the round counter; the next conforming verdict emits `review-round: 0`
  and `rebaseline: yes`. An explicit operator rebaseline override also emits
  round 0 with `rebaseline: yes` only when its durable PR record names the
  current head, the overridden trusted verdict, and the exact reason in
  `rebaseline-reason:`. The override record is authorization evidence, not a
  substitute for applying the binding issue's current scope.
- If the count cannot be determined, the reviewer emits `blocked` rather than
  guessing a round number.

## Verdict states

The verdict state vocabulary is exactly:

- `merge-candidate`
- `needs-fix`
- `needs-human`
- `blocked`

No other verdict state is in contract.

## Scope mismatch and exception handling

A syntactically valid closing reference is necessary but insufficient. Reviewers must compare the live governing issue body, derived brief clarifications, actual changed-file list, and full diff. A repairable unmet binding criterion is a `fix-now` finding under `### Spec` and yields `needs-fix`; an issue/brief authority or scope contradiction yields `needs-human`; unavailable issue, brief, PR files, diff, or GitHub identity evidence yields `blocked`. None may produce `merge-candidate`. Re-scope a partial implementation before retaining a closing keyword; keep the broader issue open.

A declared exception must use exactly one machine-readable PR-body block:

```text
tracer-exception: v1
category: trivial-docs | maintenance | emergency
reason: <specific rationale>
evidence: <inspectable URL or repository path>
authorization: <trusted GitHub approval/comment/incident record URL>
```

`trivial-docs` is limited to non-substantive documentation/text edits that do not change workflow, API, security, or policy behavior. `maintenance` is limited to bounded mechanical maintenance with independently visible validation. `emergency` requires an inspectable incident or operational record and trusted maintainer authorization. The PR's actual diff and file list must fit the category; filenames and author statements do not establish eligibility. Missing, stale, untrusted, inaccessible, mismatched, or ambiguous evidence yields `needs-human` or `blocked`, never an exemption. Material policy documentation, including this issue's workflow changes, is not trivial documentation. The reviewer must make positive and negative exception decisions from accessible independent evidence. A declaration alone is not evidence of successful verification. If the active review surface cannot inspect the issue, PR files/diff, or trusted approval record, classify the exception `blocked` or `needs-human`; never pass based on author text. Repository-local documentation or CLI checks cannot prove another review surface ran those live reads. A valid exception changes neither the verdict schema nor merge authorization and must be rechecked after edits, approval changes, or a new head.

## Finding dispositions

Each finding carries a disposition. The disposition vocabulary is exactly:

- `fix-now` — must be addressed before merge. Any open `fix-now` blocks
  `merge-candidate`.
- `follow-up-issue` — spun into a new issue; record the number.
- `defer` — real but not blocking; left open with a reason.
- `reject` — reviewer pushed back with evidence; no action.
- `needs-human` — judgment/scope/product call the agent must not make alone.

`scope-creep` is **not** a disposition in this contract. Scope-excluded findings
are `follow-up-issue`.

Each finding row names its actionable target(s) in `<file/area>` exactly as the
target token(s) appear in `blocking-set`; multiple distinct findings may share
one target, and a finding's identity within a verdict is its 1-based order among
the finding rows in `### Standards` then `### Spec`. A `fix-now` finding whose
target is missing, ambiguous, a bare directory, or absent from `blocking-set`
is not actionable; non-`fix-now` findings cannot authorize edits.

## Stale-finding rule

On round `N > 0`, a finding against code that has not changed since round 0 is
`follow-up-issue`, not `fix-now` — unless it is a correctness or security
regression, which stays `fix-now` at any round.

Acceptance-criteria rule: an unmet acceptance criterion of the binding issue is
`fix-now` at any round while the PR still closes that issue, unless the agent
cannot carry out its remediation in this repository with its available tools and
capabilities. In that agent-unremediable case, the finding is `needs-human`, not
`fix-now`, even when it is an unmet acceptance criterion. Examples include
required evidence that cannot be attached through the available GitHub interface,
physical-device or manual interactive verification, and a check for which the
repository has no capable CI. Do not use this exception for work that is merely
difficult or has not yet been attempted.

Every agent-unremediable finding must include a manual-verification checklist
that states what to check, where to check it (for example, the PR's deploy preview
URL), and the expected result. If the location or environment is unavailable,
state who must provide it and what must be checked once available. This explicit
`needs-human` disposition takes precedence over the acceptance-criterion
`fix-now` rule. For other unmet acceptance criteria, `follow-up-issue` is
available only if the closing linkage changes in the same pass so the PR no
longer closes the issue. This carve-out resolves a round-1 / round-2 conflict
observed in an earlier private-repository review.

Rationale: a gate that can raise pre-existing conditions at any round has no
termination condition.

## Circuit breaker

The breaker counts corrective rounds, not total conforming verdicts.

A corrective round is a post-baseline review whose diff since the previously
reviewed SHA touches at least one file named in the prior blocking set. A rerun
on an unchanged head does not increment the breaker. A merge or rebase whose
diff touches none of those files is not corrective and does not increment the
breaker.

After two corrective rounds, any later corrective review yields `needs-human`.

In that same verdict the reviewer records a disposition for every surviving
finding:

- regressions stay `fix-now` and are named as human blocking concerns; the
  `blocking-set` remains empty for `needs-human`;
- everything else becomes `follow-up-issue` with a one-line summary suitable
  for filing.

The breaker never silently waives a finding and never auto-files an issue
itself.

## Semantic test assertion adequacy

The Spec review assesses whether tests establish each binding observable behavioral outcome, separately from whether those tests executed successfully. On round `0`, identify each observable behavior required by the binding issue body, including behavior stated in an explicitly binding Goal or Scope even when Acceptance criteria only says that the spec passes. For each outcome, inspect the relevant test setup and actual assertions, then record a compact outcome-to-test/assertion mapping in the existing Spec review prose. Cite the assertion that demonstrates the outcome, or name the inadequate or missing coverage; do not add parser fields. Ask whether the assertion would fail if the required behavior were a no-op or incorrect.

A test name, green run, count, mocked success, UI echo, or author claim is not proof of a different required outcome. For example, if the binding behavior is listing creation that persists, an assertion that only checks echoed title text does not prove persistence; cite an assertion observing the persisted listing or an equivalent independent result. Use the smallest appropriate observable boundary. Do not require direct database assertions when a reliable end-to-end observation proves the result. Later rounds apply this adequacy check to claimed changed coverage only within the existing prior-blocking-set and changed-diff scope; do not reopen unrelated unchanged findings or reset rounds. Do not invent requirements from unmarked brief additions, or require tests for non-behavioral criteria properly verified by another evidence type. Missing or inadequate assertions for a binding unmet outcome are findings under the existing disposition and verdict-precedence rules, not a new verdict type.

## Runner-generated test evidence

For tracer-workflow, CI publishes a runner-generated Bun JUnit artifact from the existing single test invocation. Current-head runner-generated test reports are the source for test node IDs when available. Select only the artifact associated with the latest applicable test check per app/name, and validate that report provenance matches the current head, run ID, attempt, base, tested commit, and tested tree. Do not fall back to an older report when the latest attempt is missing, expired, or mismatched. A report whose provenance does not match the latest check is not passing-node evidence. Runner output establishes that a test executed and passed; it does not establish that its assertions demonstrate the required behavior. Preserve the round rule below: any changed-node coverage claim must match test node IDs in the diff, the assertions for each claimed behavioral outcome must be adequate under the existing scope boundary, and those exact IDs must have a passing result in valid current-head runner output. A valid report's provenance must also agree with trusted PR and GitHub Actions metadata for repository, event, workflow, head tree, checked-out commit, and checked-out tree. The provenance records the event base and the tested base separately: the tested base is the checked-out merge commit's first parent as GitHub reports it, may be newer than the event base, and is valid only when GitHub's compare shows it identical to or ahead of the event base. A report whose provenance step recorded errors is not passing-node evidence.

## Readiness and evidence continuity

`merge-candidate` is determined by the target branch's required status-check
configuration.

- Docs-only allowlist: `README.md`, `RUNTIME.md`, `STACK.md`, and `docs/**`.
  These paths remain allowlisted only while they contain portable adopter-neutral
  documentation. `CONTEXT.md`, `WORKFLOW.md`, `AGENTS.md`, `.agents/repo-context.md`
  (delegated operational and safety policy), `skills/**`, `actions/**`, `prompts/**`,
  workflow and Review Gate contract files, and all other paths are not allowlisted.
  File extensions do not grant an exception.
- Docs-only path: when every changed path matches the docs-only allowlist, replace
  changed-path exercise with all applicable required checks green at the current
  head (when configured), a passing `pr-body` check at the current head, and a
  clean Review Gate content review at that same head. The `pr-body` check must
  pass even when it is not a branch-required check. Missing, pending, or failing
  configured required checks or `pr-body` evidence emits `blocked`; older-head
  results never count. Any non-allowlisted path, including a mixed PR, uses the
  ordinary path-coverage rules below.
- Configured path: all applicable required checks are green at the current head,
  and at least one applicable required check exercises the changed paths.
- No-required-check path: at least one green CI/check run on the current head
  exercises the changed paths.
- For changes outside the docs-only allowlist, a no-capable-check escalation is
  allowed only when repository CI/check configuration is known, every configured
  required check has a successful result at the current head, and none can
  exercise the changed paths. If any required check is failing, pending, or
  missing from current-head check evidence, emit `blocked` regardless of whether
  it can exercise the changed paths. When all required checks are green but none
  can exercise the changed paths, an otherwise-clean review emits a `needs-human`
  finding, not `blocked`. Include the manual-verification checklist required
  above; identify the behavior to verify, where to verify it (for example, the
  PR's deploy preview URL), and the expected result. This applies to both
  readiness paths when no capable check exists.
- If readiness configuration or current-head evidence cannot be established,
  emit `blocked` rather than assuming no capable check exists. Older-head results
  do not satisfy readiness.
- Draft status is informational and does not change readiness or review
  requirements. A clean draft that satisfies readiness is `merge-candidate`;
  use `gh pr ready N` as its next action. Changing draft status alone does not
  require another verdict at the same SHA.
- Older-head results never count.
- Branch protection is not required. `getBranch protected: false` is sufficient evidence that no classic required checks exist; `/protection` is not required, and its 403 is not a readiness blocker when `protected: false`. Record the readiness evidence path in the Review Record as `available`, `plan-unavailable`, or `indeterminate`. Try `rules/branches/{branch}` first; when the calling surface rejects it before reaching GitHub (including HTTP 400/unsupported endpoint), fall through to `rulesets`. HTTP 403 with the exact body message `Upgrade to GitHub Pro or make this repository public to enable this feature.` from either endpoint, with no classic required checks, uses the no-required-check path and records `plan-unavailable`; name the successful evidence call next to the path. Captured bodies: 2026-10-08 rules-for-branch, HTTP 403, `{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-rules-for-a-branch","status":"403"}`; 2026-10-10 get-all-repository-rulesets on a private repo under GitHub Free, HTTP 403, `{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-all-repository-rulesets","status":"403"}`. Any other status or message, including HTTP 400 except the described pre-GitHub endpoint rejection, or both rules calls unreachable, is `rules-unverifiable`: record `indeterminate`, name each call and status, and preserve every fix-now file in `blocking-set`. Record `available` when usable configuration is obtained.
- Merge remains HITL by default. An explicitly authorized repository auto-merge workflow may merge only a current `merge-candidate` for the exact reviewed head after independently revalidating the trusted verdict, blocking labels, current-head required checks (or the contract's no-required-check path), and exact-head guard. A verdict is not merge authorization outside that configured path. `needs-human`, explicit human-only findings, one-way-door decisions, and any other stated human approval remain HITL.

On round `N > 0`, compare the current evidence bundle with the prior round's bundle. For any claim of added or changed coverage, require new or modified test node IDs in the diff since the previously reviewed SHA, and verify those exact IDs are present in the latest applicable, provenance-validated runner-generated output showing they passed at the current head. A changed test ID with a green current-head result is consistent even when the aggregate test count is unchanged; this includes replacing an invalid test with a valid one. A claim that lacks matching changed test IDs or current-head green runner output is an evidence inconsistency: report it as a `fix-now` finding under `needs-fix`, not `blocked`. Reserve `blocked` for missing or incomplete current-head CI/readiness evidence needed to determine the check-run gate.

## Real responses and new test files

A PR that parses output from another service, tool, or export must show one real response it was run against or state that it is unverified. The PR body carries this on its `Real response:` Evidence line, as `skills/from-issue/references/pr-body-contract.md` describes. A synthetic or hand-written fixture is not a real response.

- Neither a real response nor `unverified: <reason>` on such a PR is a `fix-now` finding with target `PR body`.
- Evidence or prose that claims the parser was checked against real output, with no real response named, is an evidence inconsistency and a `fix-now` finding.
- With `unverified: <reason>`, record the gap in the Review Record and do not record `runtime-verification: pass` for the parsing path. If an acceptance criterion requires real output, the unmet-criterion rules in this contract apply.

A new test file that is absent from the current-head CI runner output is a `fix-now` finding, whatever local runs show. This covers every test file the PR adds, renames, or copies. Check each file named on the `New test files in CI:` Evidence line against the linked current-head run. When the runner output cannot be read, say so in the Review Record and apply the readiness rules above; do not treat local output as a substitute. Target the runner config or workflow file that leaves the test out, not the test file.

## Verdict precedence

Apply the first matching rule, in this order:

1. If a credible review cannot be completed, emit `blocked`.
2. If any finding has disposition `needs-human`, or the circuit breaker is
   triggered, emit `needs-human`.
3. If any `fix-now` findings remain, emit `needs-fix`, regardless of draft status
   or one-way-door designation.
4. If the review is otherwise clean and `Door: one-way`, emit `needs-human`.
5. If the review is clean and readiness is satisfied, emit `merge-candidate`.
6. Otherwise emit `blocked`.

For one-way-door PRs, the designation alone does not prevent fixing ordinary
findings. Escalate to a human after those findings are cleared. Explicit
`needs-human` findings and the circuit breaker always take precedence over
`fix-now`. Agent-unremediable acceptance-criterion findings are explicitly
`needs-human`; a no-capable-check readiness gap becomes a `needs-human` finding
only when the review is otherwise clean. Thus these cases use the existing
precedence order and still yield exactly one verdict state; other `fix-now`
findings remain `needs-fix` when no higher-priority rule matches.

## What the reader does per state

- `merge-candidate` + SHA current + non-draft PR → eligible for the authorized
  repository auto-merge path only after that workflow independently verifies the
  current verdict, blocking labels, current-head checks, and exact-head guard.
  A verdict alone is not authorization; otherwise HITL approval still applies.
- `needs-fix` + SHA current → run the fix pass on `fix-now` findings via
  `skills/from-pr-review/references/disposition-rules.md`; any push invalidates this verdict and requires a
  fresh review.
- `needs-human` → stop. No automatic fix pass may be launched, at any SHA.
- `blocked` → stop, surface the blocker (for example parse failure or
  required-check coverage gap). Evidence inconsistencies are `fix-now` findings
  under `needs-fix`, not `blocked`.
- SHA stale (any state) → do nothing; wait for a verdict on current head.

`needs-human` is a hard stop for automated actors.

A reader that cannot parse `review-round:` must treat the verdict as unparseable
and stop rather than defaulting to round 0.

## Consumers

The following consumers must change to conform to this contract:

- `skills/review-gate/PROMPT.md` — emit `review-round:` and apply the round,
  stale-finding, and circuit-breaker rules.
- `skills/from-pr-review/SKILL.md` — require per-item disposition via
  `skills/from-pr-review/references/disposition-rules.md` before any fixer batch, and align its disposition
  vocabulary.
- `tooling/review-gate-poller/` — parse `review-round:` and refuse to act on
  `needs-human`.
- `prompts/agent-brief.md` — mark requirements as derived from the issue body vs
  newly discovered.

Do not treat those consumers as conforming until their follow-up PRs land.
