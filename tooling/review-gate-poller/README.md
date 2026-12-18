# review-gate-poller

Polls open PRs for the latest conforming `review-gate` verdict comment. A
conforming gate comment has `head-sha`, `review-round`, and `reviewed-files`, and
its `head-sha` matches the PR's current head. On a fresh `needs-fix`, the poller
dispatches the configured harness command (default `codex exec`) to apply the
fix pass through `from-pr-review`. Pushing a new commit invalidates that verdict,
so the cycle repeats until `merge-candidate`.

Only `needs-fix` triggers autonomous repair through this poller. The separate
repository auto-merge workflow may act on `merge-candidate` only when explicitly
authorized and after its independent current-head checks; `needs-human` and
`blocked` remain human decisions. Malformed gate-marked comments are logged and
never trigger a fix pass.

## Setup

The poller is disabled by default; enabling it is an explicit adopter action.
Requires `bun`, authenticated `gh`, and the configured harness executable on PATH.

```
# smoke-test by hand first
cd tooling/review-gate-poller
TRACER_REVIEWER_LOGINS=<comma-separated-logins> RG_REPO=<owner/repo> RG_WORKDIR=<repo working dir> bun poller.ts

# then install the launchd job (edit paths + env in the plist first)
mkdir -p ~/.local/state/review-gate
cp com.tracer.review-gate-poller.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.tracer.review-gate-poller.plist
```

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `RG_REPO` | yes | `owner/repo` to poll |
| `RG_WORKDIR` | yes | repo working directory where the fix pass runs |
| `RG_STATE_PATH` | no | idempotency state; defaults under `~/.local/state` |
| `RG_HARNESS_COMMAND` | no | JSON array of executable and args; defaults to `["codex","exec"]` |
| `TRACER_REVIEWER_LOGINS` | yes | comma-separated GitHub reviewer logins; unset or empty rejects verdicts |

`RG_HARNESS_COMMAND` is the single command surface for automated fix dispatch;
the poller does not dispatch reviews, which run through `codex-gate`. It must be
a JSON array of non-empty strings, for example `["codex","exec"]`; the executable
is resolved from `PATH` and the prompt is appended as the final argument.

Configured harnesses can signal terminal failures with a structured JSON error
object on stderr/stdout (`type`/`code` fields such as `usage_limit_reached`,
`usage_limit_exceeded`, `authentication_error`, or `command_unavailable`) or
recognized auth/usage text. Terminal failures persist a safe category and
diagnostic code only; raw credential-bearing stderr is not written to state or
logs.

## Notes

The poller runs only while the machine is awake. If it misses a verdict, read the
latest gate comment and start the session manually. The verdict remains on
GitHub either way.

The poller exits 0 when a run completes. A non-zero exit means a setup or runtime
error. An unavailable harness command, authentication failure, or plan/usage
exhaustion is recorded as a terminal escalated state and reported without retrying
or falling back to another command, provider, model, or billing path.
