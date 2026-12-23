import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { issueBindingContractIssues, issueExceptionContractIssues } from "./check-review-gate-contract-issue-binding";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

function sources() {
  return {
    contract: read("skills/review-gate/references/verdict-contract.md"),
    prompt: read("skills/review-gate/PROMPT.md"),
    body: read("skills/from-issue/references/pr-body-contract.md"),
  };
}

test("requires binding issue resolution, actual diff scope, and fail-closed outcomes", () => {
  const current = sources();
  expect(issueBindingContractIssues(current.contract, current.prompt)).toEqual([]);
  const broken = current.contract
    .replace("Before evaluating scope, resolve the governing issue from GitHub's live PR `closingIssuesReferences` connection and verify the body target, repository, issue identity, and open state.", "Trust the submitted issue URL.")
    .replace("Reviewers must compare the live governing issue body, derived brief clarifications, actual changed-file list, and full diff.", "Reviewers check the title.");
  expect(issueBindingContractIssues(broken, current.prompt).filter(({ file }) => file.endsWith("verdict-contract.md"))).toHaveLength(2);
});

test("requires structured exception category, evidence, and authorization in both contracts", () => {
  const current = sources();
  expect(issueExceptionContractIssues(current.contract, current.prompt, current.body)).toEqual([]);
  const broken = current.contract.replace("authorization: <trusted GitHub approval/comment/incident record URL>", "authorization: <optional>");
  expect(issueExceptionContractIssues(broken, current.prompt, current.body).filter(({ file }) => file.endsWith("verdict-contract.md"))).toHaveLength(1);
  const noCapabilityBoundary = current.contract.replace("If the active review surface cannot inspect the issue, PR files/diff, or trusted approval record, classify the exception `blocked` or `needs-human`; never pass based on author text.", "Assume the review surface reads all records.");
  expect(issueExceptionContractIssues(noCapabilityBoundary, current.prompt, current.body).filter(({ file }) => file.endsWith("verdict-contract.md"))).toHaveLength(1);
});
