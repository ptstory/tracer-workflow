# Review Gate Auto-send

This package requests a Review Gate review after `from-issue` or `from-pr-review` finishes, unless the PR already has a trusted verdict for its current head. `TRACER_REVIEW_LAUNCH` defaults to `auto`, preserving the current macOS `open -g` flow; set it to `manual` for a fail-closed, visible URL that does not open a browser. Neither mode claims that `open -g` preserves foreground focus. The interactive 20+20 focus test is pending operator verification in issue #319.

## Install the userscript

Install Tampermonkey in the browser profile used for ChatGPT. Choose **Create a new script**, replace the editor contents with `review-gate-autosend.user.js` from this directory, and save it.
Keep `ALLOWED_OWNERS` restricted to repository owners you trust. The script allows only `ptstory`. Verify the behavior against a disposable PR before relying on it.

The userscript runs at `document-start` because ChatGPT removes the `q` parameter after reading it. It autosends only when `autosend=1`, a valid full head SHA and request ID are present, the URL contains exactly an allowed PR prompt with only the supported operator-reason and correction-record additions, and the composer text exactly matches that prompt. It targets `form button[aria-label="Send"]` first and waits for the composer to remain unchanged for 1.5 seconds. It locks and stores an idempotency key per repository/PR/head/request across tabs; if Web Locks are unavailable or another tab owns the request, it does not send. After 30 seconds without a settled composer it leaves the prompt for manual sending.

## Run after an issue or fix pass

`from-issue` and `from-pr-review` run this helper with the full PR URL after pushing their final commit:

The helper is resolved from the installed Tracer skill location, not the target repository. For the standard `~/.agents/skills/<skill>` installation, run:

```sh
skill_dir="$(cd "$HOME/.agents/skills/from-issue" && pwd -P)"
TRACER_REVIEWER_LOGINS=<comma-separated-logins> bun "$skill_dir/../../tooling/review-gate-autosend/review-gate-autosend.ts" https://github.com/<owner>/<repo>/pull/<n>
```

Use `from-pr-review` in place of `from-issue` when running that skill.

The helper reads the current PR head, body, and comments through `gh`, then uses the canonical verdict parser and configured trusted reviewer allowlist. A conforming verdict for the current head suppresses a normal request and prints the verdict and its next action. A stale or missing verdict defaults to auto mode and opens a URL containing the SHA-bound, per-request autosend parameters. In manual mode it prints a URL without those parameters, confirms that it did not open a browser or submit the prompt, and instructs the operator to open the URL in a fresh Review Gate conversation and submit the prompt.

Set `TRACER_REVIEW_LAUNCH=manual` for the conservative no-open fallback. Any other value except `auto` or `manual` fails closed.

For a **verified PR-body-only correction without a new commit**, save the exact old PR body before editing to a local file, then call `review-gate-autosend.ts --after-pr-body-fix --before-body-file <PATH> <PR_URL>`. The helper requires a trusted current-head `needs-fix` verdict whose sole blocking target is `PR body`, verifies that the saved snapshot differs from the live body, and posts an idempotent durable record with escaped before/after text, hashes, the prior verdict permalink, and reviewed head. The new Review Gate request includes the record permalink. It fails closed if the snapshot is absent/unchanged or the trusted verdict cannot be linked. Do not use the flag for code findings, mixed blockers, or unchanged PR metadata.

To explicitly rebaseline despite a trusted current-head verdict, an operator may pass `--rebaseline "<reason>"` (one non-empty line, at most 500 characters). The helper records the reason and prior verdict in an idempotent PR comment, then includes the exact reason and record link in the review request. The reviewer can use this durable record as the explicit operator override, must still review the current binding scope, and must emit round 0 with `rebaseline: yes` and the same `rebaseline-reason:` field. This operator-only field is not required for automatic round-0 rebaselines after an issue is late-created or materially amended, and historical valid verdicts remain accepted.

If GitHub data, reviewer configuration, a durable record permalink, or required body snapshot cannot be read, the helper fails closed and does not launch Review Gate.
