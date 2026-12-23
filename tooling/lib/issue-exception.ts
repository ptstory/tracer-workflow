export type ExceptionCategory = "trivial-docs" | "maintenance" | "emergency";
export type ExceptionReviewClassification = "text-only" | "mechanical" | "incident-repair" | "unknown";
export type ExceptionDecision = { status: "eligible" | "invalid" | "needs-human" | "blocked"; reason: string; category?: ExceptionCategory };

export type ExceptionVerification = {
  evidenceUrl: string | null;
  authorizationUrl: string | null;
  evidenceAccessible: boolean;
  authorizationAccessible: boolean;
  trusted: boolean;
  approved: boolean;
  currentHead: boolean;
  classification: ExceptionReviewClassification;
  policyBehaviorChanged: boolean;
  validationPassed: boolean;
};

type ExceptionDeclaration = { category: ExceptionCategory; reason: string; evidence: string; authorization: string };

function inspectableEvidence(value: string): boolean {
  return /^https:\/\/\S+$/.test(value) || /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/.test(value);
}

function parseDeclaration(body: string): ExceptionDeclaration | ExceptionDecision {
  const blocks = [...body.matchAll(/```(?:text|yaml|yml)?\s*\n(tracer-exception: v1\n[\s\S]*?)\n```/g)];
  const mentions = body.match(/tracer-exception:\s*v1/g) ?? [];
  if (blocks.length !== 1 || mentions.length !== 1) return { status: "invalid", reason: "Expected exactly one fenced tracer-exception v1 declaration." };
  const fields = new Map<string, string>();
  for (const line of blocks[0][1].split(/\r?\n/).slice(1)) {
    const match = line.match(/^([a-z-]+):\s*(.*?)\s*$/);
    if (!match || fields.has(match[1])) return { status: "invalid", reason: "Exception fields are malformed, duplicated, or unsupported." };
    fields.set(match[1], match[2]);
  }
  if (fields.size !== 4 || !["category", "reason", "evidence", "authorization"].every((field) => fields.has(field))) {
    return { status: "invalid", reason: "Exception declaration must include category, reason, evidence, and authorization only." };
  }
  const category = fields.get("category");
  const reason = fields.get("reason") ?? "";
  const evidence = fields.get("evidence") ?? "";
  const authorization = fields.get("authorization") ?? "";
  if (category !== "trivial-docs" && category !== "maintenance" && category !== "emergency") {
    return { status: "invalid", reason: "Exception category is not supported." };
  }
  if (!reason || !inspectableEvidence(evidence) || !/^https:\/\/github\.com\/\S+$/.test(authorization)) {
    return { status: "invalid", reason: "Reason, inspectable evidence, and a GitHub authorization URL are required." };
  }
  return { category, reason, evidence, authorization };
}

export function evaluateIssueException(body: string, verification: ExceptionVerification): ExceptionDecision {
  const declaration = parseDeclaration(body);
  if ("status" in declaration) return declaration;
  const { category, evidence, authorization } = declaration;
  if (!verification.evidenceAccessible || !verification.authorizationAccessible) {
    return { status: "blocked", category, reason: "Required evidence or authorization could not be independently inspected." };
  }
  if (verification.evidenceUrl !== evidence || verification.authorizationUrl !== authorization) {
    return { status: "needs-human", category, reason: "The inspected evidence or authorization does not match the declaration." };
  }
  if (!verification.trusted || !verification.approved || !verification.currentHead) {
    return { status: "needs-human", category, reason: "Authorization is untrusted, stale, or not an approval for the current head." };
  }
  const scopeMatches = category === "trivial-docs"
    ? verification.classification === "text-only" && !verification.policyBehaviorChanged
    : category === "maintenance"
      ? verification.classification === "mechanical" && verification.validationPassed && !verification.policyBehaviorChanged
      : verification.classification === "incident-repair" && verification.validationPassed;
  if (!scopeMatches) return { status: "needs-human", category, reason: "The independently inspected diff does not fit the declared exception category." };
  return { status: "eligible", category, reason: "The current-head authorization and independently reviewed diff satisfy the declared narrow exception." };
}
