import { describe, expect, test } from "bun:test";
import { auditIssuePr, type AuditInput, type ClosingReference, type IssueState } from "./issue-pr-audit";

const reference: ClosingReference = { number: 210, url: "https://github.com/ptstory/tracer-workflow/issues/210", repository: "ptstory/tracer-workflow" };
const issue: IssueState = { number: 210, state: "closed", url: reference.url, isPullRequest: false };
const base: AuditInput = {
  repository: "ptstory/tracer-workflow",
  prNumber: 500,
  prUrl: "https://github.com/ptstory/tracer-workflow/pull/500",
  prState: "MERGED",
  mergedAt: "2026-12-20T00:00:00Z",
  baseBranch: "main",
  defaultBranch: "main",
  references: [reference],
  issues: new Map([[210, issue]]),
  dispositionComments: null,
  successorExists: null,
  now: Date.parse("2026-12-23T00:00:00Z"),
};

describe("read-only issue/PR closure audit", () => {
  test("passes when a default-branch merge closes its one intended issue", () => {
    expect(auditIssuePr(base)).toMatchObject({ status: "pass", issueUrls: [reference.url] });
  });

  test("does not claim pass when the intended issue is still open after propagation", () => {
    const result = auditIssuePr({ ...base, issues: new Map([[210, { ...issue, state: "open" }]]) });
    expect(result.status).toBe("fail");
    expect(result.reason).toContain("remains open");
  });

  test("fails when the merged default-branch issue stays open beyond propagation", () => {
    const result = auditIssuePr({ ...base, issues: new Map([[210, { ...issue, state: "open" }]]) });
    expect(result.status).toBe("fail");
    expect(result.reason).toContain("remains open");
  });

  test("keeps an open issue pending while GitHub closure propagation can still be in flight", () => {
    const openIssue = { ...issue, state: "open" };
    const result = auditIssuePr({ ...base, now: Date.parse("2026-12-20T00:01:00Z"), issues: new Map([[210, openIssue]]) });
    expect(result.status).toBe("pending");
    expect(result.reason).toContain("propagation window");
  });

  test("keeps non-default-branch merges pending rather than claiming issue closure", () => {
    const openIssue = { ...issue, state: "open" };
    expect(auditIssuePr({ ...base, baseBranch: "release/1.x", issues: new Map([[210, openIssue]]) })).toMatchObject({ status: "pending" });
  });

  test("fails for unexpected extra targets and foreign repository targets", () => {
    const extra = { ...reference, number: 211, url: "https://github.com/ptstory/tracer-workflow/issues/211" };
    expect(auditIssuePr({ ...base, references: [reference, extra] }).status).toBe("fail");
    expect(auditIssuePr({ ...base, references: [{ ...reference, repository: "other/repo" }] }).status).toBe("fail");
  });

  test("fails when a merged PR closes an additional parent or related issue", () => {
    const parent = { ...reference, number: 209, url: "https://github.com/ptstory/tracer-workflow/issues/209" };
    const extraReferences = [reference, parent];
    const extraIssues = new Map([[210, issue], [209, { ...issue, number: 209, url: parent.url }]]);
    expect(auditIssuePr({ ...base, references: extraReferences, issues: extraIssues }).status).toBe("fail");
  });

  test("distinguishes missing API data from an invalid closure result", () => {
    expect(auditIssuePr({ ...base, references: null }).status).toBe("unverifiable");
    expect(auditIssuePr({ ...base, issues: new Map() }).status).toBe("unverifiable");
    expect(auditIssuePr({ ...base, issues: new Map([[210, { ...issue, isPullRequest: true }]]) }).status).toBe("fail");
  });

  test("fails closed for closed-unmerged PR without a durable successor disposition", () => {
    const openIssue = { ...issue, state: "open" };
    const input = { ...base, prState: "CLOSED" as const, mergedAt: null, issues: new Map([[210, openIssue]]), dispositionComments: [] };
    expect(auditIssuePr(input)).toMatchObject({ status: "fail", issueUrls: [reference.url] });
  });

  test("passes supersession only for one durable same-repository target and an open original issue", () => {
    const comments = ["## Superseded PR disposition\n\nsuccessor-pr: https://github.com/ptstory/tracer-workflow/pull/501"];
    const openIssue = { ...issue, state: "open" };
    const input = { ...base, prState: "CLOSED" as const, mergedAt: null, issues: new Map([[210, openIssue]]), dispositionComments: comments, successorExists: true };
    expect(auditIssuePr(input)).toMatchObject({ status: "pass" });
    expect(auditIssuePr({ ...input, successorExists: false }).status).toBe("fail");
    expect(auditIssuePr({ ...input, dispositionComments: null }).status).toBe("unverifiable");
  });
});
