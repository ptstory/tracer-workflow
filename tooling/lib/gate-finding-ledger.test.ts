import { describe, expect, test } from "bun:test";

import { buildGateFindingLedger } from "./gate-finding-ledger";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PERMALINK = "https://github.com/acme/repo/pull/98#issuecomment-777";
const LOGINS = ["reviewer"];

function verdictBody(
  state: string,
  blockingSet: string,
  findings: { standards?: string[]; spec?: string[] } = {},
  options: { head?: string; nextAction?: string } = {},
): string {
  const standards = (findings.standards ?? ["- No blocking findings."]).join("\n");
  const spec = (findings.spec ?? ["- No blocking findings."]).join("\n");
  return [
    `## review-gate: ${state}`,
    `head-sha: ${options.head ?? HEAD}`,
    "review-round: 0",
    "reviewed-files: 2",
    `blocking-set:${blockingSet === "" ? "" : ` ${blockingSet}`}`,
    `next-action: ${options.nextAction ?? "from-pr-review https://github.com/acme/repo/pull/98"}`,
    "",
    "### Standards",
    standards,
    "",
    "### Spec",
    spec,
    "",
  ].join("\n");
}

function build(body: string, overrides: Partial<Parameters<typeof buildGateFindingLedger>[0]> = {}) {
  return buildGateFindingLedger({
    body,
    permalink: PERMALINK,
    authorLogin: "reviewer",
    trustedReviewerLogins: LOGINS,
    prHeadSha: HEAD,
    ...overrides,
  });
}

describe("buildGateFindingLedger", () => {
  test("replays a gate-only file finding with no inline thread into a ledger row", () => {
    const result = build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard on the write path."],
    }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.rows).toEqual([{
      sourceId: `gate ${PERMALINK}#finding-1`,
      findingNumber: 1,
      section: "Standards",
      severity: "high",
      originalDisposition: "fix-now",
      location: "src/api.ts",
      targets: ["src/api.ts"],
      finding: "missing auth guard on the write path.",
      candidate: true,
    }]);
    expect(result.rows[0]).not.toHaveProperty("threadId");
  });

  test("accepts a missing-directory creation target that does not exist at the reviewed head", () => {
    const result = build(verdictBody("needs-fix", ".impeccable/config.json", {
      spec: ["- [high] [fix-now] .impeccable/config.json — create the missing .impeccable directory with this tracked file."],
    }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.blockingTargets).toEqual([".impeccable/config.json"]);
    expect(result.rows[0]?.targets).toEqual([".impeccable/config.json"]);
    expect(result.rows[0]?.candidate).toBe(true);
  });

  test("surfaces a bare directory target or directory-like finding location instead of authorizing it", () => {
    const bareTarget = build(verdictBody("needs-fix", ".impeccable/", {
      spec: ["- [high] [fix-now] .impeccable/ — create the missing directory."],
    }));
    expect(bareTarget.kind).toBe("unresolved");
    if (bareTarget.kind === "unresolved") {
      expect(bareTarget.issues.some((issue) => issue.code === "invalid-target" && issue.target === ".impeccable/")).toBe(true);
    }

    const directoryLocation = build(verdictBody("needs-fix", ".impeccable/config.json", {
      spec: ["- [high] [fix-now] .impeccable/ — create the missing directory."],
    }));
    expect(directoryLocation.kind).toBe("unresolved");
    if (directoryLocation.kind === "unresolved") {
      expect(directoryLocation.issues.some((issue) => issue.code === "ambiguous-target")).toBe(true);
      expect(directoryLocation.issues.some((issue) => issue.code === "unmatched-blocking-target")).toBe(true);
    }
  });

  test("rejects a missing directory whose name ends in a recognized file extension", () => {
    // Gate 329 round-2 finding 3 reproduction: a suffix alone is not file intent when the
    // finding itself says the target is a directory.
    const expectAmbiguous = (result: ReturnType<typeof build>, target: string) => {
      expect(result.kind).toBe("unresolved");
      if (result.kind !== "unresolved") return;
      expect(result.issues.some((issue) => issue.code === "ambiguous-target" && issue.target === target)).toBe(true);
    };
    expectAmbiguous(build(verdictBody("needs-fix", "docs.md", {
      spec: ["- [high] [fix-now] docs.md — Create the missing docs.md directory."],
    }), { repositoryFiles: ["src/api.ts"] }), "docs.md");
    expectAmbiguous(build(verdictBody("needs-fix", "docs.md", {
      spec: ["- [high] [fix-now] docs.md — Create the missing docs.md directory."],
    })), "docs.md");
    expectAmbiguous(build(verdictBody("needs-fix", "guides/notes.json", {
      spec: ["- [high] [fix-now] `guides/notes.json` — add a folder named `notes.json` for the per-guide notes."],
    }), { repositoryFiles: ["src/api.ts"] }), "guides/notes.json");
    expectAmbiguous(build(verdictBody("needs-fix", "assets.yaml", {
      spec: ["- [medium] [fix-now] assets.yaml — create assets.yaml/ and move the fixtures into it."],
    }), { repositoryFiles: ["src/api.ts"] }), "assets.yaml");

    // Legitimate file creation and existing tracked files stay actionable.
    const creation = build(verdictBody("needs-fix", ".impeccable/config.json", {
      spec: ["- [high] [fix-now] .impeccable/config.json — create the missing .impeccable directory with this tracked file."],
    }), { repositoryFiles: ["src/api.ts"] });
    expect(creation.kind).toBe("ok");
    const newDoc = build(verdictBody("needs-fix", "docs/new-guide.md", {
      spec: ["- [medium] [fix-now] docs/new-guide.md — add the guide under the docs directory."],
    }), { repositoryFiles: ["docs/index.md", "src/api.ts"] });
    expect(newDoc.kind).toBe("ok");
    const trackedExtensionless = build(verdictBody("needs-fix", "Makefile", {
      spec: ["- [medium] [fix-now] Makefile — the test target skips the tooling directory."],
    }), { repositoryFiles: ["Makefile", "src/api.ts"] });
    expect(trackedExtensionless.kind).toBe("ok");
  });

  test("reads directory intent from nearby wording without rejecting file targets named beside a directory", () => {
    // Cases from the pre-push break-it pass on the Gate 329 round-2 fixes.
    const one = (target: string, wording: string) => build(verdictBody("needs-fix", target, {
      spec: [`- [high] [fix-now] ${target} — ${wording}`],
    }), { repositoryFiles: ["src/api.ts"] });
    for (const wording of [
      "Create docs.md as a directory.",
      "docs.md must be a directory, not a file.",
      "Create the docs.md subdirectory.",
      "Create the docs.md subfolder.",
      "Create docs.md (a directory) for the pages.",
      "Create a new directory, docs.md, for the pages.",
      "Create folder docs.md.",
      "Create the directory `docs.md`.",
    ]) {
      const result = one("docs.md", wording);
      expect(result.kind === "unresolved" && result.issues.some((issue) => issue.code === "ambiguous-target" && issue.target === "docs.md")).toBe(true);
    }
    for (const [target, wording] of [
      ["docs/guide.md", "Add to the docs folder guide.md describing setup."],
      ["scripts/deploy.sh", "Create in the scripts dir deploy.sh to run the release."],
      ["docs/README.md", "Each directory README.md must link back to the index."],
      ["docs/README.md", "README.md in the docs directory must link back to the index."],
      ["docs/guide.md", "add docs/guide.md to the docs directory."],
      ["src/dir.ts", "Create src/dir.ts with the dir helper."],
    ] as const) {
      expect(one(target, wording).kind).toBe("ok");
    }
  });

  test("rejects existing and missing bare directory targets without a slash while preserving extensionless files", () => {
    const repositoryFiles = [".impeccable/existing.md", "src/api.ts", "tracer-adoption:v1", "tooling/lib/review-gate-eligibility.ts"];
    const existingDirectory = build(verdictBody("needs-fix", ".impeccable", {
      spec: ["- [high] [fix-now] .impeccable — create the missing directory."],
    }), { repositoryFiles });
    expect(existingDirectory.kind).toBe("unresolved");
    if (existingDirectory.kind === "unresolved") {
      expect(existingDirectory.issues.some((issue) => issue.code === "invalid-target" && issue.target === ".impeccable")).toBe(true);
    }

    const missingDirectory = build(verdictBody("needs-fix", ".impeccable", {
      spec: ["- [high] [fix-now] .impeccable — create the missing .impeccable directory."],
    }), { repositoryFiles: ["src/api.ts", "tooling/lib/review-gate-eligibility.ts"] });
    expect(missingDirectory.kind).toBe("unresolved");
    if (missingDirectory.kind === "unresolved") {
      expect(missingDirectory.issues.some((issue) => issue.code === "invalid-target" && issue.target === ".impeccable")).toBe(true);
    }

    const extensionlessFile = build(verdictBody("needs-fix", "tracer-adoption:v1", {
      standards: ["- [high] [fix-now] tracer-adoption:v1 — adopt the updated root artifact."],
    }), { repositoryFiles });
    expect(extensionlessFile.kind).toBe("ok");
    if (extensionlessFile.kind === "ok") {
      expect(extensionlessFile.rows[0]?.targets).toEqual(["tracer-adoption:v1"]);
      expect(extensionlessFile.rows[0]?.candidate).toBe(true);
    }
  });

  test("fails closed on dotted directory targets with or without tree evidence while keeping intended file creation", () => {
    const dottedDirectory = (target: string) => verdictBody("needs-fix", target, {
      spec: [`- [high] [fix-now] ${target} — add the versioned docs.`],
    });
    const invalid = (result: ReturnType<typeof build>, target: string) => {
      expect(result.kind).toBe("unresolved");
      if (result.kind === "unresolved") {
        expect(result.issues.some((issue) => issue.code === "invalid-target" && issue.target === target)).toBe(true);
      }
    };

    // No tree evidence: an internal dot is not proof of a file.
    invalid(build(dottedDirectory("docs.v2")), "docs.v2");
    invalid(build(dottedDirectory("packages/api.v1")), "packages/api.v1");
    // Tree evidence that docs.v2 is a directory.
    invalid(build(dottedDirectory("docs.v2"), { repositoryFiles: ["docs.v2/index.md", "src/api.ts"] }), "docs.v2");
    // Tree evidence that docs.v2 does not exist: still a bare dotted name, not an intended file.
    invalid(build(dottedDirectory("docs.v2"), { repositoryFiles: ["src/api.ts"] }), "docs.v2");

    // Intended file creation keeps working with and without a tree.
    const intended = (target: string, repositoryFiles?: string[]) => build(verdictBody("needs-fix", target, {
      spec: [`- [high] [fix-now] ${target} — create the missing file.`],
    }), repositoryFiles === undefined ? {} : { repositoryFiles });
    expect(intended(".impeccable/config.json").kind).toBe("ok");
    expect(intended("docs.v2/index.md").kind).toBe("ok");
    expect(intended("docs/new-guide.md", ["src/api.ts"]).kind).toBe("ok");
    expect(intended("config/app.YAML", ["src/api.ts"]).kind).toBe("ok");
    // An existing tracked file with an unrecognized suffix is accepted on tree evidence.
    expect(intended("data/export.v2", ["data/export.v2"]).kind).toBe("ok");
  });

  test("rejects a target nested under an existing file, which can never be created", () => {
    const nested = (target: string, repositoryFiles: string[]) => build(verdictBody("needs-fix", target, {
      standards: [`- [high] [fix-now] ${target} — add the config.`],
    }), { repositoryFiles });
    for (const [target, tree] of [
      ["src/api.ts/config.json", ["src/api.ts"]],
      ["src/api.ts/deep/config.json", ["src/api.ts", "README.md"]],
      ["README.md/notes.md", ["./README.md"]],
    ] as const) {
      const result = nested(target, [...tree]);
      expect(result.kind).toBe("unresolved");
      if (result.kind !== "unresolved") continue;
      expect(result.issues).toContainEqual(expect.objectContaining({ code: "invalid-target", target }));
    }
    // A missing file under an existing directory, or under a path the tree does not show, is still accepted.
    expect(nested("src/config.json", ["src/api.ts"]).kind).toBe("ok");
    expect(nested("src/new/config.json", ["src/api.ts"]).kind).toBe("ok");
  });

  test("rejects a blocking-set target containing a pipe, which no ledger area cell can carry", () => {
    const result = build(verdictBody("needs-fix", "src/a|b.ts", {
      standards: ["- [high] [fix-now] src/a|b.ts — guard reads a || b."],
    }));
    expect(result.kind).toBe("unresolved");
    if (result.kind !== "unresolved") return;
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "invalid-target", target: "src/a|b.ts" }));
    // A pipe in the finding text alone is fine at intake.
    expect(build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts — guard reads a || b."],
    })).kind).toBe("ok");
  });

  test("maps a PR-body-only evidence finding to the literal PR body target", () => {
    const result = build(verdictBody("needs-fix", "PR body", {
      spec: ["- [high] [fix-now] PR body — the evidence SHA in the PR body is stale."],
    }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.rows[0]?.targets).toEqual(["PR body"]);
    expect(result.rows[0]?.sourceId).toBe(`gate ${PERMALINK}#finding-1`);
    expect(result.rows[0]?.candidate).toBe(true);
  });

  test("preserves mixed file and PR-body targets and dispositions", () => {
    const result = build(verdictBody("needs-fix", "src/api.ts, PR body", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard."],
      spec: ["- [medium] [fix-now] PR body — evidence SHA is stale.", "- [low] [defer] src/metrics.ts — optional dashboard work."],
    }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.rows.map((row) => ({
      sourceId: row.sourceId,
      targets: row.targets,
      originalDisposition: row.originalDisposition,
      candidate: row.candidate,
    }))).toEqual([
      { sourceId: `gate ${PERMALINK}#finding-1`, targets: ["src/api.ts"], originalDisposition: "fix-now", candidate: true },
      { sourceId: `gate ${PERMALINK}#finding-2`, targets: ["PR body"], originalDisposition: "fix-now", candidate: true },
      { sourceId: `gate ${PERMALINK}#finding-3`, targets: [], originalDisposition: "defer", candidate: false },
    ]);
  });

  test("keeps multiple findings that share one target distinguishable", () => {
    const result = build(verdictBody("needs-fix", "src/api.ts", {
      standards: [
        "- [high] [fix-now] `src/api.ts` (`writeHandler`) — missing auth guard.",
        "- [medium] [fix-now] src/api.ts — missing input validation.",
      ],
    }));

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => row.sourceId)).toEqual([
      `gate ${PERMALINK}#finding-1`,
      `gate ${PERMALINK}#finding-2`,
    ]);
    expect(result.rows.map((row) => row.targets)).toEqual([["src/api.ts"], ["src/api.ts"]]);
    expect(result.rows.map((row) => row.finding)).toEqual(["missing auth guard.", "missing input validation."]);
  });

  test("refuses untrusted, stale, wrong-state, and malformed verdicts", () => {
    const body = verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard."],
    });
    expect(build(body, { authorLogin: "stranger" })).toMatchObject({ kind: "not-authorized", reason: "untrusted" });
    expect(build(body, { trustedReviewerLogins: [] })).toMatchObject({ kind: "not-authorized", reason: "untrusted" });
    expect(build(body, { authorLogin: null })).toMatchObject({ kind: "not-authorized", reason: "untrusted" });
    expect(build(body, { prHeadSha: OTHER_HEAD })).toMatchObject({ kind: "not-authorized", reason: "stale" });
    expect(build(verdictBody("needs-human", "", {}, { nextAction: "gh pr view 98 --web" })))
      .toMatchObject({ kind: "not-authorized", reason: "state", state: "needs-human" });
    expect(build(verdictBody("blocked", "", {}, { nextAction: "gh pr checks 98" })))
      .toMatchObject({ kind: "not-authorized", reason: "state", state: "blocked" });
    expect(build(verdictBody("merge-candidate", "", {}, { nextAction: `gh pr merge 98 --squash --match-head-commit ${HEAD}` })))
      .toMatchObject({ kind: "not-authorized", reason: "state", state: "merge-candidate" });
    expect(build("## review-gate: needs-fix\nhead-sha: bad\n")).toMatchObject({ kind: "not-authorized", reason: "malformed" });
    expect(build(verdictBody("needs-fix", ""))).toMatchObject({ kind: "not-authorized", reason: "malformed" });
  });

  test("surfaces missing, ambiguous, malformed, duplicate, and unmatched gate targets", () => {
    const missing = build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] the write endpoint — missing auth guard."],
    }));
    expect(missing.kind).toBe("unresolved");
    if (missing.kind === "unresolved") {
      expect(missing.issues.some((issue) => issue.code === "missing-target")).toBe(true);
    }

    const malformedRow = build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts requires an auth guard."],
    }));
    expect(malformedRow.kind).toBe("unresolved");
    if (malformedRow.kind === "unresolved") {
      expect(malformedRow.issues.some((issue) => issue.code === "malformed-finding")).toBe(true);
    }

    const continuationRow = build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard.", "  Additional context on a second line."],
    }));
    expect(continuationRow.kind).toBe("unresolved");
    if (continuationRow.kind === "unresolved") {
      expect(continuationRow.issues.some((issue) => issue.code === "malformed-finding")).toBe(true);
    }

    const duplicate = build(verdictBody("needs-fix", "src/api.ts, src/api.ts", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard."],
    }));
    expect(duplicate.kind).toBe("unresolved");
    if (duplicate.kind === "unresolved") {
      expect(duplicate.issues.some((issue) => issue.code === "duplicate-target")).toBe(true);
    }

    const unmatched = build(verdictBody("needs-fix", "src/api.ts, src/db.ts", {
      standards: ["- [high] [fix-now] src/api.ts — missing auth guard."],
    }));
    expect(unmatched.kind).toBe("unresolved");
    if (unmatched.kind === "unresolved") {
      expect(unmatched.issues.some((issue) => issue.code === "unmatched-blocking-target" && issue.target === "src/db.ts")).toBe(true);
    }
  });

  test("non-fix-now findings cannot authorize edits or cover a blocking target", () => {
    const deferred = build(verdictBody("needs-fix", "src/api.ts", {
      standards: ["- [high] [defer] src/api.ts — missing auth guard."],
    }));
    expect(deferred.kind).toBe("unresolved");
    if (deferred.kind === "unresolved") {
      expect(deferred.rows[0]?.candidate).toBe(false);
      expect(deferred.issues.some((issue) => issue.code === "unmatched-blocking-target")).toBe(true);
    }
  });
});
