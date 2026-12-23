import { describe, expect, test } from "bun:test";
import { evaluateIssueException, type ExceptionVerification } from "./issue-exception";

const evidence = "https://github.com/ptstory/tracer-workflow/actions/runs/500";
const authorization = "https://github.com/ptstory/tracer-workflow/pull/500#pullrequestreview-123";
const valid: ExceptionVerification = {
  evidenceUrl: evidence,
  authorizationUrl: authorization,
  evidenceAccessible: true,
  authorizationAccessible: true,
  trusted: true,
  approved: true,
  currentHead: true,
  classification: "text-only",
  policyBehaviorChanged: false,
  validationPassed: true,
};

function declaration(category: string, values: { reason?: string; evidence?: string; authorization?: string } = {}): string {
  return `\`\`\`text\ntracer-exception: v1\ncategory: ${category}\nreason: ${values.reason ?? "bounded and verified change"}\nevidence: ${values.evidence ?? evidence}\nauthorization: ${values.authorization ?? authorization}\n\`\`\``;
}

describe("independently verified issue exceptions", () => {
  test("allows current trusted text-only exception after independent diff inspection", () => {
    expect(evaluateIssueException(declaration("trivial-docs"), valid).status).toBe("eligible");
  });

  test("rejects absent, duplicate, unknown, or incomplete declarations", () => {
    expect(evaluateIssueException("tracer-exception: v1", valid).status).toBe("invalid");
    expect(evaluateIssueException(`${declaration("trivial-docs")}\n${declaration("trivial-docs")}`, valid).status).toBe("invalid");
    expect(evaluateIssueException(declaration("unknown"), valid).status).toBe("invalid");
    expect(evaluateIssueException(declaration("trivial-docs", { reason: "", evidence: "", authorization: "" }), valid).status).toBe("invalid");
  });

  test("blocks on unavailable evidence and sends stale or untrusted authorization to a human", () => {
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, evidenceAccessible: false }).status).toBe("blocked");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, authorizationAccessible: false }).status).toBe("blocked");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, trusted: false }).status).toBe("needs-human");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, currentHead: false }).status).toBe("needs-human");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, approved: false }).status).toBe("needs-human");
  });

  test("does not trust mismatched evidence, diff classification, or policy edits", () => {
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, evidenceUrl: "https://example.invalid" }).status).toBe("needs-human");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, classification: "unknown" }).status).toBe("needs-human");
    expect(evaluateIssueException(declaration("trivial-docs"), { ...valid, policyBehaviorChanged: true }).status).toBe("needs-human");
  });

  test("requires mechanical validation or incident evidence for the other categories", () => {
    expect(evaluateIssueException(declaration("maintenance"), { ...valid, classification: "mechanical" }).status).toBe("eligible");
    expect(evaluateIssueException(declaration("maintenance"), { ...valid, classification: "mechanical", validationPassed: false }).status).toBe("needs-human");
    expect(evaluateIssueException(declaration("emergency"), { ...valid, classification: "incident-repair" }).status).toBe("eligible");
    expect(evaluateIssueException(declaration("emergency"), { ...valid, classification: "mechanical" }).status).toBe("needs-human");
  });
});
