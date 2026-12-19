import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { REPOS, classifyGateState, configuredRepos } from "./gate-state";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

type Harness = {
  root: string;
  binDir: string;
  ghLog: string;
};

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "gate-state-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const ghLog = join(root, "gh.log");
  writeFileSync(ghLog, "", "utf8");
  return { root, binDir, ghLog };
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function writeGhStub(h: Harness, responses: Record<string, unknown[] | { error: string }>): void {
  const cases = Object.entries(responses)
    .map(([repo, payload]) => {
      if (Array.isArray(payload)) {
        return `  ${shQuote(repo)}) printf '%s' ${shQuote(JSON.stringify(payload))} ;;
`;
      }

      return `  ${shQuote(repo)}) printf '%s\n' ${shQuote(payload.error)} >&2
    exit 1 ;;
`;
    })
    .join("");

  writeExecutable(
    join(h.binDir, "gh"),
    `#!/bin/sh
set -eu
printf '%s\n' "$*" >> ${shQuote(h.ghLog)}
if [ "$1" != "pr" ] || [ "$2" != "list" ]; then
  printf '%s\n' "unexpected gh args: $*" >&2
  exit 64
fi
repo=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      repo="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
case "$repo" in
${cases}  *) printf '[]' ;;
esac
`,
  );
}

function runGateState(h: Harness, args: string[] = [], reviewerLogins = "reviewer", repos = REPOS.join(",")) {
  return spawnSync("bun", ["tooling/gate-state/gate-state.ts", ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TRACER_REVIEWER_LOGINS: reviewerLogins,
      TRACER_REPOS: repos,
      PATH: `${h.binDir}:${process.env.PATH ?? ""}`,
    },
    encoding: "utf8",
  });
}

function gateRows(draft: boolean): unknown[] {
  return [
    {
      number: 1,
      title: "ungated",
      headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      comments: [],
      isDraft: draft,
    },
    {
      number: 2,
      title: "current",
      headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      comments: [
        {
          body: "## review-gate: needs-fix\nhead-sha: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/2\n",
          author: { login: "reviewer" },
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      isDraft: draft,
    },
    {
      number: 3,
      title: "stale",
      headRefOid: "cccccccccccccccccccccccccccccccccccccccc",
      comments: [
        {
          body: "## review-gate: needs-fix\nhead-sha: dddddddddddddddddddddddddddddddddddddddd\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/3\n",
          author: { login: "reviewer" },
          createdAt: "2026-01-02T00:00:00Z",
        },
      ],
      isDraft: draft,
    },
  ];
}

describe("tooling/gate-state/gate-state.ts", () => {
  let harness: Harness;

  beforeEach(() => {
    process.env.TRACER_REVIEWER_LOGINS = "reviewer";
    harness = makeHarness();
  });

  afterEach(() => {
    rmSync(harness.root, { recursive: true, force: true });
  });

  test("fails closed before querying PRs without reviewer configuration", () => {
    writeGhStub(harness, {});
    const result = runGateState(harness, ["--json"], "");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("TRACER_REVIEWER_LOGINS must contain at least one reviewer login");
    expect(readFileSync(harness.ghLog, "utf8")).toBe("");
  });

  test("loads repository fleet from runtime configuration", () => {
    expect(configuredRepos({ TRACER_REPOS: "acme/project-a, acme/project-b" })).toEqual([
      "acme/project-a",
      "acme/project-b",
    ]);
  });

  test("classifies ungated, current, and stale PRs in the default table", () => {
    const responses = Object.fromEntries(REPOS.map((repo) => [repo, gateRows(false)]));
    writeGhStub(harness, responses);

    const result = runGateState(harness);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("ungated");
    expect(result.stdout).toContain("current");
    expect(result.stdout).toContain("stale");
    expect(readFileSync(harness.ghLog, "utf8").trim().split("\n")).toEqual(
      REPOS.map((repo) => `pr list --repo ${repo} --state open --json number,title,headRefOid,comments,isDraft`),
    );
  });

  test("--json returns the same classifications", () => {
    const responses = Object.fromEntries(REPOS.map((repo) => [repo, gateRows(false)]));
    writeGhStub(harness, responses);

    const result = runGateState(harness, ["--json"]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(
      (JSON.parse(result.stdout) as Array<{ repo: string; number: number; gateState: string }>).map(
        ({ repo, number, gateState }) => ({ repo, number, gateState }),
      ),
    ).toEqual(
      [...REPOS].sort().flatMap((repo) => [
        { repo, number: 1, gateState: "ungated" },
        { repo, number: 2, gateState: "current" },
        { repo, number: 3, gateState: "stale" },
      ]),
    );
  });

  test("does not classify a PR from an older conforming verdict when the latest marked comment is malformed", () => {
    expect(
      classifyGateState("acme/project-alpha", {
        number: 99,
        title: "malformed latest",
        headRefOid: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        isDraft: false,
        comments: [
          {
            body: "## review-gate: needs-fix\nhead-sha: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/99\n",
            author: { login: "reviewer" },
            createdAt: "2026-01-01T00:00:00Z",
          },
          {
            body: "## review-gate: needs-fix\nhead-sha: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nreview-round: invalid\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/99\n",
            author: { login: "reviewer" },
            createdAt: "2026-01-02T00:00:00Z",
          },
        ],
      }).gateState,
    ).toBe("ungated");
  });

  test("--count-open excludes drafts", () => {
    const responses = Object.fromEntries(
      REPOS.map((repo) => [
        repo,
        [
          {
            number: 1,
            title: "open",
            headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            comments: [],
            isDraft: false,
          },
          {
            number: 2,
            title: "draft",
            headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            comments: [
              {
                body: "## review-gate: needs-fix\nhead-sha: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/2\n",
                author: { login: "reviewer" },
                createdAt: "2026-01-01T00:00:00Z",
              },
            ],
            isDraft: true,
          },
          {
            number: 3,
            title: "open-two",
            headRefOid: "cccccccccccccccccccccccccccccccccccccccc",
            comments: [
              {
                body: "## review-gate: needs-fix\nhead-sha: dddddddddddddddddddddddddddddddddddddddd\nreview-round: 0\nreviewed-files: 1\nblocking-set: src/api.ts\nnext-action: from-pr-review https://github.com/acme/project/pull/3\n",
                author: { login: "reviewer" },
                createdAt: "2026-01-02T00:00:00Z",
              },
            ],
            isDraft: false,
          },
        ],
      ]),
    );
    writeGhStub(harness, responses);

    const result = runGateState(harness, ["--count-open"]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(String(REPOS.length * 2));
  });

  test("continues when gh fails for one repo and warns on stderr", () => {
    const repos = ["acme/project-a", "acme/project-b"];
    const [failedRepo, ...rest] = repos;
    const responses = Object.fromEntries([
      [failedRepo, { error: "gh auth failed for repo" }],
      ...rest.map((repo) => [repo, gateRows(false)]),
    ]);
    writeGhStub(harness, responses);

    const result = runGateState(harness, [], "reviewer", repos.join(","));

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`warning: failed to load open PRs for ${failedRepo}`);
    expect(result.stdout).toContain(rest[0]);
    expect(result.stdout).not.toContain(failedRepo);
  });
});
