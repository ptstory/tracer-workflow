# Security Policy

## Reporting a vulnerability

Please do **not** open a public GitHub issue for a security vulnerability.

Report vulnerabilities privately to the repository maintainers through GitHub:
message a maintainer directly, or use the maintainer contact listed on the
repository owner's GitHub profile. Include:

- the affected component or file (for example `skills/`, `tooling/`, `scripts/`),
- a description of the issue and its impact,
- steps to reproduce or a proof of concept, if you have one, and
- any suggested fix, if you have one.

Do not include secrets, tokens, or credentials in a report. If a report
contains sensitive material, say so and the maintainers will arrange a safe
channel.

## Supported versions

| Version | Supported |
|---|---|
| Current `main` | Yes |
| Older commits / forks | No |

Security fixes land on `main` through the normal issue → PR workflow
described in [`CONTRIBUTING.md`](./CONTRIBUTING.md) and
[`WORKFLOW.md`](./WORKFLOW.md). There are no maintained release branches.

## What counts as a vulnerability

Anything that lets an attacker bypass the repository's review gate, forge an
evidence bundle or verdict, execute unintended code through tooling or
scripts, or expose credentials. Reports about adopter deployments configured
from this repository's templates are also welcome; note which adopter
configuration (from `tracer-adoption:v1`) applies.

## Response expectations

This is a maintainer-run project with no dedicated security team, so response
times are best-effort. Reports are acknowledged by a maintainer on GitHub,
triaged against current `main`, and fixed through a PR with an evidence
bundle. Credit is given to reporters in the fixing PR or commit message
unless you prefer to remain anonymous.
