import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, test } from "bun:test";

import { latestConformingGateComment, latestConformingGateVerdict, parseGateBody, parseGateComment, parseGateReviewMetadata } from "./verdict";
import type { Comment } from "./verdict";
import type { Verdict } from "./verdict";

const verdictExamples = readFileSync(
  new URL("../../skills/review-gate/references/verdict-examples.md", import.meta.url),
  "utf8",
);

function extractVerdictBlocks(text: string): string[] {
  return [...text.matchAll(/```verdict\s*\n([\s\S]*?)\n```/g)].map((match) => match[1]);
}

beforeEach(() => { process.env.TRACER_REVIEWER_LOGINS = "reviewer"; });

describe("parseGateReviewMetadata", () => {
  test("returns trusted blocking targets and an explicit round-zero rebaseline", () => {
    expect(parseGateReviewMetadata("review-round: 0\nblocking-set: src/api.ts, tooling/poller.ts\nrebaseline: yes\n")).toEqual({
      blockingTargets: ["src/api.ts", "tooling/poller.ts"],
      blockingFindings: [],
      blockingFindingsComplete: false,
      rebaseline: true,
    });
  });

  test("extracts each fix-now finding with its target, severity, and full wording", () => {
    const metadata = parseGateReviewMetadata("blocking-set: tooling/lib/review-gate-eligibility.ts\n\n### Standards\n- **[high] [fix-now] `tooling/lib/review-gate-eligibility.ts` (`hasNewDurableDisposition`)** — Bind durable evidence to each actual finding.\n");
    expect(metadata).toEqual({
      blockingTargets: ["tooling/lib/review-gate-eligibility.ts"],
      blockingFindings: [{
        targets: ["tooling/lib/review-gate-eligibility.ts"],
        severity: "high",
        finding: "Bind durable evidence to each actual finding.",
      }],
      blockingFindingsComplete: true,
      rebaseline: false,
    });
  });

  test("keeps one finding with all its targets and matches target tokens with bounded names", () => {
    const multiTarget = parseGateReviewMetadata(`blocking-set: src/a.ts, src/b.ts

### Standards
- [high] [fix-now] \`src/a.ts\`, \`src/b.ts\` — shared guard missing.
`);
    expect(multiTarget?.blockingFindings).toEqual([{
      targets: ["src/a.ts", "src/b.ts"],
      severity: "high",
      finding: "shared guard missing.",
    }]);
    expect(multiTarget?.blockingFindingsComplete).toBe(true);

    const overlapping = parseGateReviewMetadata(`blocking-set: a.ts, data.ts

### Standards
- [high] [fix-now] \`data.ts\` — guard missing.
`);
    expect(overlapping?.blockingFindings).toEqual([{
      targets: ["data.ts"],
      severity: "high",
      finding: "guard missing.",
    }]);
    expect(overlapping?.blockingFindingsComplete).toBe(false);
  });

  test("marks blocking findings incomplete when a blocked path or same-file finding is unparsed", () => {
    const acrossPaths = parseGateReviewMetadata(`blocking-set: src/api.ts, src/db.ts

### Standards
- **[high] [fix-now] \`src/api.ts\` (input validation)** — Reject invalid values.
- **[high] [fix-now] \`src/db.ts\` (authentication): Require an authenticated caller.
  Additional context for the finding.
`);
    expect(acrossPaths?.blockingFindings).toEqual([{
      targets: ["src/api.ts"],
      severity: "high",
      finding: "Reject invalid values.",
    }]);
    expect(acrossPaths?.blockingFindingsComplete).toBe(false);

    const samePath = parseGateReviewMetadata(`blocking-set: src/api.ts

### Standards
- **[high] [fix-now] \`src/api.ts\` (input validation)** — Reject invalid values.
- **[high] [fix-now] \`src/api.ts\` (authorization): Require an authorized caller.
  Additional context for the finding.
`);
    expect(samePath?.blockingFindings).toEqual([{
      targets: ["src/api.ts"],
      severity: "high",
      finding: "Reject invalid values.",
    }]);
    expect(samePath?.blockingFindingsComplete).toBe(false);
  });

  test("fails closed on invalid rebaseline markers", () => {
    expect(parseGateReviewMetadata("review-round: 1\nblocking-set: src/api.ts\nrebaseline: yes\n")).toBeNull();
    expect(parseGateComment([{
      author: { login: "reviewer" },
      createdAt: "2026-10-01T00:00:00Z",
      body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 1\nreviewed-files: 1\nblocking-set: src/api.ts\nrebaseline: yes\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n",
    }], { pullRequestNumber: 98 }).kind).toBe("invalid");
    expect(parseGateReviewMetadata("review-round: 0\nblocking-set: src/api.ts\nrebaseline: no\n")).toBeNull();
    expect(parseGateReviewMetadata("review-round: 0\nblocking-set: src/api.ts\nrebaseline: yes\nrebaseline: yes\n")).toBeNull();
  });

  test("preserves historical and ordinary issue-scope rebaselines without operator reasons", () => {
    const body = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nrebaseline: yes\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n";
    const parseAt = (createdAt: string, suffix: string) => parseGateComment([{
      author: { login: "reviewer" },
      createdAt,
      body: body.replace("next-action:", `${suffix}next-action:`),
    }], { pullRequestNumber: 98 });
    expect(parseAt("2026-12-03T23:59:59Z", "").kind).toBe("parsed");
    expect(parseAt("2026-12-07T00:00:00Z", "").kind).toBe("parsed");
    expect(parseAt("2026-12-07T00:00:00Z", "rebaseline-reason: \n").kind).toBe("invalid");
    expect(parseAt("2026-12-07T00:00:00Z", "rebaseline-reason: amended issue scope\n")).toMatchObject({
      kind: "parsed",
      verdict: { rebaselineReason: "amended issue scope" },
    });
    expect(parseAt("2026-12-07T00:00:00Z", `rebaseline-reason: ${"x".repeat(501)}\n`).kind).toBe("invalid");
  });
});

describe("parseGateComment", () => {
  test("parses a conforming verdict with its round", () => {
    const comment = parseGateComment([
      {
        body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 3\nblocking-set: src/api.ts\n",
        author: { login: "reviewer" },
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);

    expect(comment).toEqual({
      kind: "parsed",
      verdict: {
        verdict: "needs-fix",
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        reviewRound: 0,
        reviewedFiles: 3,
        commentedAt: "2026-01-01T00:00:00Z",
        commentId: null,
        commentUrl: null,
        lastEditedAt: "2026-01-01T00:00:00Z",
      },
    });
  });

  test("ignores a newer untrusted marker and reports its author", () => {
    const warn = console.warn;
    const messages: string[] = [];
    console.warn = (message: string) => { messages.push(message); };
    try {
      const body = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\n";
      const comments = [
        { author: { login: "reviewer" }, body, createdAt: "2026-01-01T00:00:00Z" },
        { author: { login: "attacker" }, body, createdAt: "2026-01-02T00:00:00Z" },
      ];
      expect(parseGateComment(comments).kind).toBe("parsed");
      expect(latestConformingGateComment(comments)?.commentedAt).toBe("2026-01-01T00:00:00Z");
      expect(messages).toContain("Ignoring review-gate comment from non-allowlisted author attacker");
    } finally {
      console.warn = warn;
    }
  });

  test("treats a newer malformed trusted marker as controlling instead of falling back", () => {
    const validBody = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\n";
    const comments = [
      { author: { login: "reviewer" }, body: validBody, createdAt: "2026-01-01T00:00:00Z" },
      { author: { login: "reviewer" }, body: validBody.replace("review-round: 0\n", "review-round: zero\n"), createdAt: "2026-08-01T00:00:00Z" },
    ];

    expect(parseGateComment(comments)).toEqual({
      kind: "invalid",
      comment: comments[1],
    });
    expect(latestConformingGateComment(comments)).toBeNull();
  });

  test("derives review rounds from trusted history and resets them at rebaseline", () => {
    const body = (declaredRound: number, rebaseline = false) => `## review-gate: merge-candidate\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: ${declaredRound}\nreviewed-files: 1\nblocking-set:\nnext-action: gh pr ready 12\n${rebaseline ? "rebaseline: yes\n" : ""}`;
    const history = [
      { id: 10, author: { login: "reviewer" }, body: body(0), createdAt: "2026-12-01T00:00:00Z" },
      { id: 11, author: { login: "reviewer" }, body: body(0), createdAt: "2026-12-02T00:00:00Z" },
    ];

    expect(parseGateComment([...history, { id: 12, author: { login: "reviewer" }, body: body(84), createdAt: "2026-12-03T00:00:00Z" }], { pullRequestNumber: 12 })).toMatchObject({
      kind: "parsed",
      verdict: { reviewRound: 2 },
    });
    expect(parseGateComment([...history, { id: 12, author: { login: "reviewer" }, body: body(0, true), createdAt: "2026-12-03T00:00:00Z" }], { pullRequestNumber: 12 })).toMatchObject({
      kind: "parsed",
      verdict: { reviewRound: 0 },
    });
    expect(parseGateComment([...history, { id: 12, author: { login: "reviewer" }, body: body(0, true), createdAt: "2026-12-03T00:00:00Z" }, { id: 13, author: { login: "reviewer" }, body: body(0), createdAt: "2026-12-04T00:00:00Z" }], { pullRequestNumber: 12 })).toMatchObject({
      kind: "parsed",
      verdict: { reviewRound: 1 },
    });
  });

  test("selects tied timestamps deterministically independent of API order", () => {
    const comments = [
      { id: 12, author: { login: "reviewer" }, body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/12\n", createdAt: "2026-12-03T00:00:00Z" },
      { id: 13, author: { login: "reviewer" }, body: `## review-gate: merge-candidate
head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
review-round: 0
reviewed-files: 1
blocking-set:
next-action: gh pr ready 12
`, createdAt: "2026-12-03T00:00:00Z" },
    ];

    expect(latestConformingGateVerdict(comments, { pullRequestNumber: 12 })?.source.id).toBe(13);
    expect(latestConformingGateVerdict([...comments].reverse(), { pullRequestNumber: 12 })?.source.id).toBe(13);
    expect(parseGateComment(comments, { pullRequestNumber: 12 })).toMatchObject({ kind: "parsed", verdict: { commentId: 13 } });
    expect(parseGateComment([...comments].reverse(), { pullRequestNumber: 12 })).toMatchObject({ kind: "parsed", verdict: { commentId: 13 } });
  });

  test("exposes selected comment provenance through the verdict CLI for valid and malformed markers", () => {
    const createdAt = "2026-12-03T00:00:00Z";
    const updatedAt = "2026-12-03T01:00:00Z";
    const validComment = {
      id: 42,
      html_url: "https://github.com/acme/repo/pull/12#issuecomment-42",
      user: { login: "reviewer" },
      body: `## review-gate: merge-candidate
head-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
review-round: 0
reviewed-files: 1
blocking-set:
next-action: gh pr ready 12
`,
      created_at: createdAt,
      updated_at: updatedAt,
    };
    const cliPath = join(dirname(fileURLToPath(import.meta.url)), "verdict-cli.ts");
    const runCli = (comments: unknown[]) => spawnSync("bun", [cliPath, "12"], {
      input: JSON.stringify(comments),
      encoding: "utf8",
      env: { ...process.env, TRACER_REVIEWER_LOGINS: "reviewer" },
    });
    const validResult = runCli([validComment]);

    expect(validResult.status, validResult.stderr).toBe(0);
    expect(JSON.parse(validResult.stdout)).toMatchObject({
      status: "valid",
      commentId: 42,
      commentUrl: validComment.html_url,
      createdAt,
      updatedAt,
      lastEditedAt: updatedAt,
    });

    const malformedComment = {
      ...validComment,
      id: 43,
      html_url: "https://github.com/acme/repo/pull/12#issuecomment-43",
      body: validComment.body.replace("review-round: 0", "review-round: invalid"),
      updated_at: "2026-12-03T02:00:00Z",
    };
    const malformedResult = runCli([validComment, malformedComment]);

    expect(malformedResult.status, malformedResult.stderr).toBe(0);
    expect(JSON.parse(malformedResult.stdout)).toMatchObject({
      status: "invalid",
      commentId: 43,
      commentUrl: malformedComment.html_url,
      createdAt,
      updatedAt: malformedComment.updated_at,
      lastEditedAt: malformedComment.updated_at,
    });
  });

  test("accepts historical verdicts without blocking-set or next-action before their schema cutoffs", () => {
    const legacyBody = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\n";
    expect(parseGateComment([
      { author: { login: "reviewer" }, body: legacyBody, createdAt: "2026-09-01T11:00:00Z" },
    ], { pullRequestNumber: 98 }).kind).toBe("parsed");
  });

  test("validates present next-action and blocking-set rules and checks the target PR", () => {
    const legacyBody = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\n";
    const legacyComment = { author: { login: "reviewer" }, body: legacyBody, createdAt: "2026-09-01T11:00:00Z" };
    expect(parseGateComment([legacyComment], { pullRequestNumber: 98 }).kind).toBe("parsed");

    const currentBody = `${legacyBody}blocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n`;
    const currentComment: Comment = { ...legacyComment, body: currentBody };
    expect(parseGateComment([currentComment], { pullRequestNumber: 98 }).kind).toBe("parsed");
    expect(parseGateComment([currentComment], { pullRequestNumber: 99 }).kind).toBe("invalid");
  });

  test("returns a validated next action and supports explicit trusted reviewer logins", () => {
    const comment: Comment = {
      author: { login: "Review-Bot" },
      body: "## review-gate: needs-human\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set:\nnext-action: gh pr view 98 --web\n",
      createdAt: "2026-09-26T20:18:26Z",
    };

    expect(parseGateComment([comment], { pullRequestNumber: 98, trustedReviewerLogins: ["review-bot"] })).toEqual({
      kind: "parsed",
      verdict: {
        verdict: "needs-human",
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        reviewRound: 0,
        reviewedFiles: 1,
        commentedAt: "2026-09-26T20:18:26Z",
        commentId: null,
        commentUrl: null,
        nextAction: "gh pr view 98 --web",
        lastEditedAt: "2026-09-26T20:18:26Z",
      },
    });
  });

  test("fails closed without an allowlist", () => {
    delete process.env.TRACER_REVIEWER_LOGINS;
    expect(() => parseGateComment([])).toThrow("TRACER_REVIEWER_LOGINS");
    expect(() => latestConformingGateComment([])).toThrow("TRACER_REVIEWER_LOGINS");
  });

  test("returns none when there is no verdict marker", () => {
    expect(
      parseGateComment([
        {
          body: "not a gate comment",
          author: { login: "reviewer" },
        createdAt: "2026-01-03T00:00:00Z",
        },
      ]),
    ).toEqual({ kind: "none" });
  });

  test("rejects a new verdict with a state-inappropriate next action", () => {
    const body = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: nonsense\n";
    expect(parseGateComment([
      { author: { login: "reviewer" }, body, createdAt: "2026-09-26T20:18:26Z" },
    ], { pullRequestNumber: 98 }).kind).toBe("invalid");
  });

  test("rejects a needs-fix verdict with an empty blocking set", () => {
    const body = "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: 0\nreviewed-files: 1\nblocking-set:\nnext-action: from-pr-review https://github.com/acme/repo/pull/98\n";
    expect(parseGateComment([
      { author: { login: "reviewer" }, body, createdAt: "2026-09-26T20:18:26Z" },
    ], { pullRequestNumber: 98 }).kind).toBe("invalid");
  });

  test("treats a verdict missing review-round as invalid", () => {
    expect(
      parseGateComment([
        {
          body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreviewed-files: 1\n",
          author: { login: "reviewer" },
        createdAt: "2026-01-04T00:00:00Z",
        },
      ]),
    ).toEqual({
      kind: "invalid",
      comment: {
        body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreviewed-files: 1\n",
        author: { login: "reviewer" },
        createdAt: "2026-01-04T00:00:00Z",
      },
    });
  });

  test("treats a verdict with non-integer review-round as invalid", () => {
    expect(
      parseGateComment([
        {
          body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: zero\nreviewed-files: 1\n",
          author: { login: "reviewer" },
        createdAt: "2026-01-01T00:00:00Z",
        },
      ]),
    ).toEqual({
      kind: "invalid",
      comment: {
        body: "## review-gate: needs-fix\nhead-sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nreview-round: zero\nreviewed-files: 1\n",
        author: { login: "reviewer" },
        createdAt: "2026-01-01T00:00:00Z",
      },
    });
  });
});

describe("verdict examples", () => {
  const blocks = extractVerdictBlocks(verdictExamples);
  const mergeCandidateBlocks = blocks.filter((block) => /^## review-gate:\s*merge-candidate\s*$/m.test(block));

  test("contains nineteen conforming verdict blocks", () => {
    expect(blocks).toHaveLength(19);
  });

  test("covers verdict precedence for draft, human stops, and blockers", () => {
    const draftBlock = blocks.find((block) => block.includes("next-action: gh pr ready 123"));
    expect(draftBlock).toBeDefined();
    expect(parseGateBody(draftBlock ?? "")?.verdict).toBe("merge-candidate");

    expect(blocks.some((block) => block.includes("review-gate: needs-fix") && block.includes("readiness evidence path: indeterminate"))).toBe(true);
    expect(blocks.some((block) => block.includes("Door: one-way") && block.includes("review-gate: needs-human"))).toBe(true);
    expect(blocks.some((block) => block.includes("Door: one-way") && block.includes("review-gate: needs-fix"))).toBe(true);
    expect(blocks.some((block) => block.includes("circuit breaker triggered after two prior corrective rounds") && block.includes("review-gate: needs-human"))).toBe(true);
    const humanStopBlock = blocks.find((block) => block.includes("explicit human-only finding takes precedence"));
    expect(humanStopBlock).toBeDefined();
    expect(parseGateBody(humanStopBlock ?? "")?.verdict).toBe("needs-human");
    expect(humanStopBlock).toMatch(/^blocking-set:\s*$/m);
    expect(humanStopBlock).toContain("[fix-now]");

    const prBodyBlock = blocks.find((block) => block.includes("PR-body contract violation"));
    expect(prBodyBlock).toBeDefined();
    expect(parseGateBody(prBodyBlock ?? "")?.verdict).toBe("needs-fix");
    expect(prBodyBlock).toContain("blocking-set: PR body");
    expect(prBodyBlock).toContain("edit the PR description directly");
  });

  test("documents round continuity from a legacy verdict to the current writer schema", () => {
    const legacyHeader = verdictExamples.match(/```text\n(## review-gate: needs-fix\n[\s\S]*?)\n```/)?.[1];
    expect(legacyHeader).toBeDefined();
    expect(legacyHeader).toContain("review-round: 0");
    expect(legacyHeader).toContain("blocking-set: src/auth.ts");
    expect(legacyHeader).not.toContain("next-action:");
    expect(verdictExamples).toContain("The missing `next-action:` does not erase that valid prior round.");
    expect(parseGateBody(mergeCandidateBlocks[1])?.reviewRound).toBe(1);
    expect(mergeCandidateBlocks[1]).toContain("next-action: gh pr merge 123");
  });

  test("includes four merge-candidate examples and they parse", () => {
    expect(mergeCandidateBlocks).toHaveLength(4);

    expect(
      mergeCandidateBlocks.map((block) => {
        const parsed = parseGateBody(block);
        if (!parsed) throw new Error("expected conforming verdict block");
        expect(parsed.verdict).toBe("merge-candidate");
        return parsed.reviewRound;
      }),
    ).toEqual([0, 1, 0, 0]);
  });

  for (const [index, block] of blocks.entries()) {
    test(`block ${index + 1} parses and round-trips`, () => {
      const marker = block.match(/^## review-gate:\s*(merge-candidate|needs-fix|needs-human|blocked)\s*$/m)?.[1] as
        | Verdict
        | undefined;
      if (!marker) throw new Error("missing verdict marker");

      const parsed = parseGateBody(block);
      if (!parsed) throw new Error("expected conforming verdict block");
      expect(parsed.verdict).toBe(marker);

      const createdAt = `2026-02-0${index + 1}T00:00:00Z`;
      const latest = latestConformingGateComment([{ author: { login: "reviewer" }, body: block, createdAt }]);

      if (!latest) throw new Error("expected latest conforming verdict");
      expect(latest).toEqual({
        ...parsed,
        reviewRound: 0,
        commentedAt: createdAt,
        commentId: null,
        commentUrl: null,
        lastEditedAt: createdAt,
      });
    });
  }

  test("keeps review-round contract semantics aligned with verdict state", () => {
    for (const block of blocks) {
      const parsed = parseGateBody(block);
      if (!parsed) throw new Error("expected conforming verdict block");

      expect(parsed.reviewRound < 3 || parsed.verdict === "needs-human").toBe(true);
    }
  });
});
