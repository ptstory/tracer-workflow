This file is append-only.
Entries are never edited or deleted.
A one-line entry is a valid entry.
Candidates enter here before they enter the stack.

## mitsuhiko/gh-issue-sync — 2026-08-27
- Source: direct link
- Claims: syncs GitHub issues to local markdown for offline batch editing.
- Verdict: skip
- Reason: batch refinement is its value and issue authoring runs in ChatGPT web, which has no filesystem access; on push it silently creates missing labels, which would worsen existing label-vocabulary drift; comments are write-only so the comment-based verdict contract state is not mirrored; does not touch PRs.
- Taken: nothing yet — the parent/blocked_by/blocks front matter plus temp-ID reference rewriting is the one piece worth revisiting if issue authoring ever moves onto a local seat.

## LilMGenius/paperthin — 2026-08-27
- Source: direct link
- Claims: 28 low-level agentic design-pattern skills, agent-agnostic, auto-updating install.
- Verdict: take-the-idea
- Reason: the nba skill duplicates the unformalized project-cockpit pattern; its state reader is bound to paperthin's own re0-plan/re0-loop cycle folders, so only its rules transfer; global auto-updating symlinked skills repeat the unpinned-plugin failure mode that cost the Jun-Aug measurement window; hate/shower/catchup/re0-memo overlap review-gate, $handoff and the instincts layer.
- Taken: nba's contract — one action not a menu, cite the state read, name the avoided move, observable done-when — to be ported against gh state.

## herdr — 2026-07-31 seen, 2026-08-27 trialing
- Source: friend running Ghostty + herdr
- Claims: agent-aware terminal runtime; persistent background server, per-pane working/blocked/idle state, ssh reattach, agent-drivable CLI.
- Verdict: undecided, in trial
- Reason: pane state duplicates what ocs was reframed around, at the multiplexer layer instead of AppleScript plus a plugin JSONL; ssh reattach addresses the standing want to steer a blocked agent from a phone. Open question: whether a session running the goal plugin, which auto-continues on idle, ever registers as blocked.
- Taken: pending trial outcome. If pane state works, ocs PR #1 and branch feat/initial-cli get closed.

## caveman — date unknown
- Source: recovered from memory
- Claims: details to be filled from chat archaeology.
- Verdict: undecided
- Reason: not yet researched — recovered from memory, details to be filled from chat archaeology.
- Taken: nothing

## mattpocock/sandcastle — 2026-09-11
- Source: mattpocock/sandcastle (MIT, TypeScript library orchestrating sandboxed coding agents via sandcastle.run(); Docker/Podman/Vercel sandbox providers; agent providers for claude-code, codex, pi, cursor, opencode, copilot).
- Claims: per-run sandbox isolation with three branch strategies (head, merge-to-head, branch); schema-validated structured output extracted from a tagged stdout block with bounded retry that resumes the same session; a split between idle timeout before a completion signal and a grace timeout after it so commits survive a hanging agent process; prompt files with {{KEY}} substitution and !`command` expansion where substituted values are inert; sandbox.exec() for harness-run verification between agent runs.
- Verdict: take-the-idea
- Reason: the library assumes a TypeScript harness is the coordination bus, which conflicts with tracer-workflow's GitHub-as-bus design, and opencode is on its non-resumable provider list so the structured-output retry and session fork do not run against the current execution seat. The mechanisms are portable independently of the library.
- Taken: nothing yet — four mechanisms logged for later evaluation against the verdict contract parser, the AFK dispatcher in #40, prompt interpolation in from-issue/agent-brief, and the gate-readiness workflow.

## senior-dev persona skill, name forgotten — date unknown
- Source: recovered from memory
- Claims: details to be filled from chat archaeology.
- Verdict: undecided
- Reason: not yet researched — recovered from memory, details to be filled from chat archaeology.
- Taken: nothing


## herdr — 2026-09-30 adopted
- Source: live trial + Herdr/Crush integration inspection
- Claims: persistent terminal/session runtime with operator-visible working/blocked/done/idle state, reattach, and an agent-drivable CLI.
- Verdict: adopt
- Reason: Herdr now covers the terminal/session-manager job OCS was being built to solve, and the Crush integration has been proven in fresh Herdr panes. The remaining goal-plugin question is closed by scope: pane status is useful operator telemetry, but it is not durable Tracer workflow state. A goal/auto-continue loop can make idle/blocked transitions transient, so GitHub issues, native blockers, checks, and SHA-bound verdicts remain authoritative.
- Taken: use Herdr for persistent panes, reattach, and human attention routing; do not use Herdr status to decide workflow eligibility or merge readiness. OCS is superseded; PR #1 is already merged/closed and its stale `feat/initial-cli` branch should be removed.

## Necmttn/ax — 2026-08-23 seen, 2026-09-26 decided
- Source: webfuse-com/awesome-autoresearch list; github.com/Necmttn/ax (AGPL-3.0-only with a separate commercial license; TypeScript + Bun, embedded DuckDB graph plus SQLite sidecar, Effect pipeline; 104 stars on 2026-09-26).
- Claims: local-first ingest of Claude Code, Codex, Pi, Omp, OpenCode and Cursor sessions plus local git history and GitHub PRs; ships as skills plus an MCP server; `ax project context --json` before work and `ax project verify --json` before reporting done; typed hook authoring for Claude Code and Codex; accepted proposals get verdicts (adopted, ignored, regressed, partial) at +3, +10 and +30 sessions per project.
- Verdict: adopt, as the ingest, storage and measurement layer under the retro-learnings instincts work.
- Reason: the per-proposal verdicts are the measurement retro-learnings never had. No Crush support upstream, and the execution seat is Crush; a local Crush reader matched a real project database exactly. ax's own session-context step runs only when the agent calls it, the pull shape that went unused under OpenCode, so push injection (a Crush PreToolUse hook returning `context` once per session) stays in retro-learnings. No ax code is copied into retro-learnings because of the AGPL. Full record: retro-learnings DECISIONS.md, 2026-09-26.
- Taken: local spike branch `spike/crush-ingest` (commit 49484f1, not pushed): 89/89 sessions, 3,587/3,587 tool calls, 97/97 errors and 33/33 subagent links against one project's `crush.db` on 2026-09-24. No Crush issues or PRs on Necmttn/ax as of that date. Frozen-copy parity and the injection hook are still to do.

## 1jehuang/jcode — 2026-11-03
- Source: https://github.com/1jehuang/jcode — Rust coding-agent harness, ~21.3k stars as of 2026-11-03.
- Claims: Native multi-agent swarm in a shared checkout: agents message each other, get notified when another agent edits a file they read, and can spawn coordinator/worker teams. Much lower per-session memory than OpenCode/Claude Code (project's own benchmarks). Multi-provider including ChatGPT and Claude OAuth.
- Verdict: take-the-idea
- Reason: Tracer's binding constraint is subscription quota and review-loop termination, not harness memory or startup. Swarm parallelism multiplies token spend; OpenCode-era data showed delegation-heavy configs costing ~2x on like work. Shared-checkout optimistic concurrency conflicts with one-issue/one-branch/one-PR isolation and fresh-session discipline. Switching would require re-porting the rtk/dcg/jev-guard hook stack and crush-config. Reported safety concerns (risk-classifier issue, installers that write hooks into other assistants, telemetry default) were not verified.
- Taken: Nothing installed. Idea noted for the herdr orchestration trial: per-worker read-set tracking with notify-on-edit between parallel workers.

## Agency — 2026-11-30
- Source: https://arxiv.org/abs/2611.12122 — “System Optimizations for Cost-Efficient Agent Harnesses,” describing the Agency platform.
- Claims: Harness-side optimizations to existing agent harnesses reportedly reduce cost by up to 35% across real-world benchmarks without reducing accuracy.
- Verdict: investigating
- Reason: The paper is a confirmed source, but its cost/context optimizations have not been evaluated in Crush. No crush-config context-growth issue existed when this entry was written; no issue link is available yet.
- Taken: Findings inform the crush-config context-growth issue when it exists; no implementation or compatibility claim is made.

## Vally — 2026-11-30
- Source: https://microsoft.github.io/vally/guides/writing-custom-executors/ and https://microsoft.github.io/vally/reference/cli/eval/; GitHub Copilot Evals identifies Vally as its eval engine at https://github.com/github/evals.
- Claims: Vally supports custom executor plugins with an `Executor` interface and a repeatable `--executor-plugin` option; Copilot Evals lists `@microsoft/vally-cli` as a dependency.
- Verdict: undecided
- Reason: The documented executor-plugin interface is real, but whether it can drive Crush has not been tested or established.
- Taken: Keep the open question: can Vally's executor-plugin interface drive Crush?

## afurmanov/harness-profiler — 2026-11-30
- Source: https://github.com/afurmanov/harness-profiler
- Claims: Records Claude Code skill, agent, and tool calls with context relationships and token costs; the README documents Claude Code web and CLI support and says Codex is not supported yet.
- Verdict: take-the-idea
- Reason: The profiler is Claude Code oriented and Crush compatibility is unverified. Its per-call/token visibility overlaps the measurement purpose of spend-vs-ship#2.
- Taken: Carry forward per-session tool/skill-call and context-cost visibility as an idea for spend-vs-ship; do not assume the profiler itself works with Crush.

## Beyond Plain MCP — 2026-11-30
- Source: https://arxiv.org/abs/2611.19123 — “Beyond Plain MCP: Do Decision Models and Code Mode Make Tool Use Cheaper and Faster?”
- Claims: In evaluations across 12 servers and up to 1,958 distractor tools, code mode reportedly used 70–90% fewer tokens than plain MCP; adding a decision layer before code mode did not produce a confirmed improvement.
- Verdict: defer
- Reason: The reported gains are for large tool catalogs. Crush's MCP surface is near-empty since octocode was disabled, so the evaluated scaling problem is not currently present here.
- Taken: Revisit only if Crush's enabled MCP catalog grows enough for catalog-scale overhead to matter.

## OpenAI Performance Factory — 2026-11-30
- Source: https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/ — published November 19, 2026.
- Claims: OpenAI describes a separate Codex session that tries to disprove a proposed diagnosis, rechecks assumptions, and tests counterfactuals before proceeding to a fix.
- Verdict: take-the-idea
- Reason: Independent adversarial diagnosis could catch a plausible but incomplete root cause before implementation; the article's production-performance context is not itself evidence of effectiveness in Tracer.
- Taken: Use a separate session to try to falsify a diagnosis before the fix as a candidate workflow practice; no implementation is implied.

## Demystifying the Autoresearch Harness — 2026-11-30
- Source: https://arxiv.org/abs/2611.28244 — “Demystifying the Autoresearch Harness: How Context and Skills Shape Self-Evolving Agents.”
- Claims: The study reports benefits from context folding and finds selective deletion of persistently unused skills more effective on average than consolidating them or promoting them to standing rules.
- Verdict: defer
- Reason: Lesson retirement depends on evidence from deployed lessons; retro-learnings lessons v0 (#37) has only just started producing lessons and needs time to accumulate a useful record.
- Taken: Revisit lesson-retirement rules after retro-learnings lessons v0 (#37) has accumulated enough lessons and usage evidence.
