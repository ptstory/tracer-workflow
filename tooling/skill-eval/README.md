# Skill evaluation harness

Minimal with/without skill harness for one named skill and a small scenario set. It runs an OpenCode executor in isolated fixture checkouts, grades each acceptance criterion with a model grader, and prints the readout, universal failures, regressions, and release-gate verdict.

## Worked scenario set

The checked-in worked set targets the installed upstream `diagnosing-bugs` skill that `from-issue` requires after #305. It includes the three upstream-required scenario types: core capability, an omission-prone checklist, and noisy context.

```sh
bun tooling/skill-eval/skill-eval.ts \
  --skill ~/.agents/skills/diagnosing-bugs \
  --scenarios tooling/skill-eval/scenarios/diagnosing-bugs.json
```

Pass any skill directory containing `SKILL.md` (or a `SKILL.md` file) to evaluate another skill. The worked scenario file defaults to the Tracer executor model (`openai/gpt-6-luna#max`); override with `--model <provider/model[#variant]>` (repeatable) and `--grader-model <ref>`. `--out <dir>` selects a new or empty output directory; non-empty directories are rejected to preserve prior run evidence. Without `--out`, a temporary directory is created. `--timeout-ms` bounds each model call, and `--opencode` selects the OpenCode executable.

Completed evaluations exit 0 and report the verdict in the `Release gate:` line; configuration, runner, or grader errors exit nonzero.

## Scenario file format

```json
{
  "version": 1,
  "name": "example-set",
  "models": ["openai/gpt-6-luna#max"],
  "grader": { "model": "openai/gpt-6-luna#max" },
  "scenarios": [
    {
      "id": "example",
      "type": "core-capability",
      "title": "Optional title",
      "critical": true,
      "prompt": "The task prompt given to the executor.",
      "fixture": { "files": { "src/app.js": "export const value = 1;\n" } },
      "criteria": [
        { "id": "criterion-id", "text": "An observable outcome the grader can check." }
      ]
    }
  ]
}
```

- `type` must be `core-capability`, `omission-checklist`, or `noisy-context`; every scenario file must include at least one of each type.
- `fixture` defines exactly one of `files` (a map of relative paths to contents) or `repo` (a relative path to a fixture directory). Paths cannot escape the fixture checkout; repo paths must resolve under the scenario directory, and fixture symlinks cannot resolve outside their fixture root.
- `critical` defaults to `true`. Only critical scenarios can block the release gate with a negative delta.
- Models and grader model may come from the scenario file or CLI flags; resolved values are recorded in the manifest.

## Output and grading

Each run writes:

- `manifest.json`: the resolved skill, scenario file, models, full grader prompt template and hash, per-run records, readout, universal failures, regressions, and verdict.
- `transcripts/<model>-<hash>--<scenario>-<hash>--<arm>-<hash>.transcript.json`: the executor events, workspace snapshot, full grader prompt, grader raw response and events, per-criterion verdicts, token usage, and wall-clock for both calls. Stable hashes preserve distinct run identities when filenames are normalized.
- `readout.txt`: the printed report.

The report includes the upstream `model | without | with | delta` table, a per-scenario table, per-run token/cost and wall-clock metrics, one criterion line per verdict naming the grader model and linking to the graded transcript, universal failures, regressions, and the `Release gate: ready` or `Release gate: not-ready` line.

The grader is automated and model-based. Its prompt is `grader-prompt.ts`; it must return one JSON object with every criterion id and a boolean pass plus an evidence-based reason. Malformed grader output fails the run and leaves the failure transcript on disk. No manual labeling is used.

Release gate:

- Not ready if any criterion has 0% passes with the skill on across all executor models.
- Not ready if any critical scenario has a negative with-minus-without delta.
- Ready otherwise.

## OpenCode isolation and measurements

- Executor runs use `opencode run --standalone --format json --auto --archived` with an isolated `XDG_CONFIG_HOME`. The without arm exposes no skills and denies the skill tool; the with arm exposes only the evaluated skill and allows only that skill name. Question prompts are denied so scripted runs do not block. A without-skill run that invokes a skill fails closed.
- Grader runs use a separate isolated config with all tools denied and no skills.
- Each fixture is initialized as a fresh git repository, and the workspace snapshot after execution is included in grading evidence.
- Token usage is aggregated from OpenCode `step_finish` events (input, output, reasoning, cache read, cache write) separately for executor and grader; cost and measured wall-clock are recorded per run.
- The parser fixture `fixtures/opencode-run-response.sample.jsonl` is a sanitized real captured `opencode run --standalone --format json` response (session/part IDs replaced; no secrets or personal data).

## Tests

```sh
bun test tooling/skill-eval/skill-eval.test.ts
```
