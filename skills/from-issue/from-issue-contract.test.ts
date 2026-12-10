import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  completeHandoff,
  incompleteHandoff,
  readyIssueBodyWithoutFilesOrVerification,
  regressionCases,
  type RegressionCase,
} from "./from-issue-contract.fixtures";

const skillRoot = dirname(fileURLToPath(import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(skillRoot, relativePath), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeHeading(heading: string): string {
  return heading.trim().toLowerCase();
}

function readSection(text: string, heading: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => normalizeHeading(line) === `## ${normalizeHeading(heading)}`);

  if (start === -1) {
    throw new Error(`Missing ## ${heading} section in SKILL.md`);
  }

  let end = lines.length;

  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) {
      end = index;
      break;
    }
  }

  return lines.slice(start + 1, end).join("\n");
}

function recognizePastedHandoff(text: string): boolean {
  const requiredSections = ["Goal", "Files", "Constraints", "Acceptance criteria", "Verification"];

  return /Issue\s+#\d+\s+handoff/i.test(text)
    && requiredSections.every((section) => new RegExp(`^${section}$`, "im").test(text));
}

function acceptsReadyIssueBody(text: string): boolean {
  const headings = text.split(/\r?\n/).map((line) => line.trim().toLowerCase());

  return headings.includes("## goal")
    && headings.includes("## acceptance criteria")
    && !/^Issue\s+#\d+\s+handoff/im.test(text);
}

function assertRegressionCase(regressionCase: RegressionCase): void {
  if (
    regressionCase.input.pastedArtifact !== undefined
    && regressionCase.input.shouldRecognizePastedArtifact !== undefined
  ) {
    expect(recognizePastedHandoff(regressionCase.input.pastedArtifact)).toBe(
      regressionCase.input.shouldRecognizePastedArtifact,
    );
  }

  if (
    regressionCase.input.issueBody !== undefined
    && regressionCase.input.shouldAcceptIssueBody !== undefined
  ) {
    expect(acceptsReadyIssueBody(regressionCase.input.issueBody)).toBe(
      regressionCase.input.shouldAcceptIssueBody,
    );
  }

  const skillDoc = read("SKILL.md");

  for (const assertion of regressionCase.skillMatches) {
    const section = normalize(readSection(skillDoc, assertion.heading)).toLowerCase();

    for (const fragment of assertion.mustContain) {
      expect(section).toContain(normalize(fragment).toLowerCase());
    }
  }
}

describe("from-issue contract", () => {
  test("handoff recognition accepts the required pasted shape and rejects incomplete copies", () => {
    expect(recognizePastedHandoff(completeHandoff)).toBe(true);
    expect(recognizePastedHandoff(incompleteHandoff)).toBe(false);
  });

  test("ready issue bodies require Goal and Acceptance criteria without pasted-handoff sections", () => {
    expect(acceptsReadyIssueBody(readyIssueBodyWithoutFilesOrVerification)).toBe(true);
    expect(acceptsReadyIssueBody("## Goal\nImplement the change.\n")).toBe(false);
    expect(acceptsReadyIssueBody("## Acceptance criteria\nThe change works.\n")).toBe(false);
    expect(acceptsReadyIssueBody(completeHandoff)).toBe(false);
  });

  test("manual from-issue prompt authorizes git operations and matches the launch template", () => {
    const manualDoc = read("../../docs/operator/herdr.md");
    const launcherPrompt = read("../../tooling/launch-lanes/prompt.txt").split(/\r?\n/)[0];
    const manualTemplate = manualDoc.match(/## Run one issue lane manually[\s\S]*?```text\r?\n([\s\S]*?)\r?\n\s*```/)?.[1];
    const manualLines = manualTemplate?.split(/\r?\n/).map((line) => line.trim());

    expect(manualLines?.[0]).toBe(launcherPrompt);
    expect(manualLines?.[1]).toBe("from-issue <issue-url>");
  });

  test("from-issue invocation authorizes only its own branch and ready-or-stop-draft PR", () => {
    const contract = normalize(readSection(read("SKILL.md"), "Contract")).toLowerCase();

    expect(contract).toContain("invoking this skill authorizes committing and pushing to the issue's own branch and creating or updating its pr (ready for review on normal completion, draft only at a stop condition)");
    expect(contract).toContain("never ask for commit or push authorization");
    expect(contract).toContain("force-push, pushing to any other branch, and merging still require explicit user instruction");
  });

  test("normal completion opens a non-draft PR only after recorded current-head checks", () => {
    const skillDoc = read("SKILL.md");
    const steps = normalize(readSection(skillDoc, "Steps")).toLowerCase();

    expect(steps).toContain("ready for review (never `--draft`)");
    expect(steps).toContain("the resulting pr is non-draft");
    expect(steps).toContain("`gh pr ready <n>`");
    expect(steps).toContain("initial pr creation to trigger ci is not lane completion");
    expect(steps).toContain("normal completion means acceptance criteria addressed, verification run, and the current-head ci result recorded from actual check-run state for the pushed head sha");
    expect(steps).toContain("only after that applicable verification condition holds is the ready transition performed");
    expect(steps).toContain("record the current-head check result before readying");
    expect(steps).toContain("verify the non-draft state");
    expect(steps).not.toContain("check-run, and merge remain downstream");
    expect(steps).toContain("check-run verification in step 10 precedes this request and the ready transition");
    expect(normalize(skillDoc).toLowerCase()).not.toContain("create or update the draft pr");
    expect(normalize(skillDoc).toLowerCase()).not.toContain("creating or updating its draft pr");
  });

  test("a stop condition with pushed work leaves a draft PR plus one next-action comment", () => {
    const steps = normalize(readSection(read("SKILL.md"), "Steps")).toLowerCase();

    expect(steps).toContain("ends at a stop condition (blocked, needs a human decision, verification failing, out of scope) with pushed partial work");
    expect(steps).toContain("the pr is or becomes a draft");
    expect(steps).toContain("convert an existing non-draft pr with `gh pr ready --undo <n>`");
    expect(steps).toContain("verify the draft state");
    expect(steps).toContain("including a stop discovered after push or while recording current-head ci in step 10");
    expect(steps).toContain("post exactly one pr comment naming the stop condition and the single next action");
    expect(steps).toContain("that one comment is the durable blocker record for this stop");
    expect(steps).toContain("do not mark it ready");
  });

  test("draft transitions are conditional on the repo contributing-rule exception", () => {
    const skillDoc = normalize(read("SKILL.md")).toLowerCase();

    expect(skillDoc).toContain("unless those rules require drafts (then follow the repo and note the exception in the pr body)");
    expect(skillDoc).toContain("draft state follows workflow.md rule 5, conditional on the repo's own contributing rules");
  });

  test("draft-means-stopped is stated once in WORKFLOW.md and pointed to by the PR-body contract", () => {
    const workflow = read("../../WORKFLOW.md");
    const prBodyContract = read("references/pr-body-contract.md");

    expect(workflow).toContain("**5. Draft means stopped.**");
    expect(workflow).toContain("opens or marks the PR ready");
    expect(prBodyContract).toContain("WORKFLOW.md rule 5 (draft means stopped)");
  });

  test("runtime documents the Crush prompt exception without embedding it in workflow or skill", () => {
    const runtime = read("../../RUNTIME.md");
    const workflow = read("../../WORKFLOW.md");
    const skillDoc = read("SKILL.md");

    expect(runtime).toContain("internal/agent/templates/coder.md.tpl");
    expect(runtime).toContain("critical rules 6 and 11");
    expect(runtime).toContain("permission or sandbox configuration");
    expect(workflow).not.toContain("coder.md.tpl");
    expect(skillDoc).not.toContain("coder.md.tpl");
  });

  test("covers all fifteen issue #20, #230, and #234 regression cases", () => {
    expect(regressionCases).toHaveLength(15);
  });

  test("plan checkpoint posts a bounded plan before implementation or stops with a split proposal", () => {
    const skillDoc = read("SKILL.md");
    const contract = normalize(readSection(skillDoc, "Contract")).toLowerCase();
    const steps = normalize(readSection(skillDoc, "Steps")).toLowerCase();
    const issueStandard = read("../../docs/ISSUE_STANDARD.md");
    const issueTemplate = read("../../.github/ISSUE_TEMPLATE/standard.md");
    const agentBriefPrompt = read("../../prompts/agent-brief.md");

    expect(contract).toContain("settled facts");
    expect(issueStandard).toContain("## Settled facts");
    expect(issueTemplate).toContain("## Settled facts");
    expect(agentBriefPrompt).toContain("**Settled facts:**");
    expect(steps).toContain("more than one pr");
    expect(steps).toContain("any acceptance criterion cannot be mapped to a concrete change");
    expect(steps).toContain("outside this repository");
    expect(steps).toContain("make no commits");
    expect(steps).toContain("post one issue comment listing the files to change");
    expect(steps).toContain("do not write code or make the first commit until the plan comment is posted");
  });

  test("diagnoses defects and unexplained verification failures before fixes without bypassing the budget", () => {
    const steps = normalize(readSection(read("SKILL.md"), "Steps")).toLowerCase();

    expect(steps).toContain("if the issue itself reports a defect, regression, or failing test, load `diagnosing-bugs`");
    expect(steps).toContain("include the named phase 1 command and its observed red output for the reported symptom in the plan comment");
    expect(steps).toContain("if a local check fails and its output does not itself state the cause, load `diagnosing-bugs` and complete phase 1 before the next edit");
    expect(steps).toContain("do not rerun a failing check without a code change in between");
    expect(steps).toContain("loop or stress- run reproductions only for non-deterministic failures; this advice never overrides the verify-budget hook");
    expect(steps).toContain("when the budget denies, stop per step 12");
  });

  test("records upstream diagnosis ownership, consumers, install path, and observed SHA-1", () => {
    const inventory = read("../../docs/architecture/WORKFLOW-STAGE-INVENTORY.md");
    const row = inventory.split("\n").filter((line) => line.includes("| Adopted upstream diagnosis: `diagnosing-bugs` |"));

    expect(row).toHaveLength(1);
    expect(row[0]).toContain("Upstream `mattpocock/skills` owns the skill semantics");
    expect(row[0]).toContain("Tracer `from-issue` and the crush-config verify-budget hook");
    expect(row[0]).toContain("`~/.agents/skills/diagnosing-bugs/SKILL.md`");
    expect(row[0]).toContain("2662d9110da86d5325959fc6246781d0fa87fdca");
  });

  test("regression case 1 asserts the execution transition into the documented Steps", () => {
    const regressionCase = regressionCases[0];
    const steps = regressionCase.skillMatches.find(({ heading }) => heading === "Steps");

    expect(steps).toBeDefined();
    expect(steps?.mustContain).toContain("validate the input artifact if it was pasted, then resume the same issue/worktree when present");
    expect(steps?.mustContain).toContain("implement the smallest safe slice");
  });

  for (const regressionCase of regressionCases) {
    test(`${regressionCase.id}. ${regressionCase.name}`, () => {
      expect(regressionCase.input.summary).toBeTruthy();
      assertRegressionCase(regressionCase);
    });
  }
});
