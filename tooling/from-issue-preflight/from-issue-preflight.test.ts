import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  assertCommitTargetAllowed,
  commitExplicitPaths,
  detectExistingPullRequest,
  ensureIssueBranch,
  extractChangedFilesLine,
  extractEvidenceHeadSha,
  fetchAndResolveBase,
  formatChangedFile,
  generateEvidenceBundle,
  isEvidenceBundleCurrent,
  preflightRepository,
  regeneratePrBodyAfterHistoryChange,
  renderEvidenceSection,
} from "./from-issue-preflight";

const sandboxes: string[] = [];

afterEach(() => {
  while (sandboxes.length > 0) {
    rmSync(sandboxes.pop()!, { recursive: true, force: true });
  }
});

const gitIdentityEnv = {
  GIT_AUTHOR_NAME: "Tracer Test",
  GIT_AUTHOR_EMAIL: "tracer@example.test",
  GIT_COMMITTER_NAME: "Tracer Test",
  GIT_COMMITTER_EMAIL: "tracer@example.test",
};

function run(command: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...gitIdentityEnv, ...extraEnv },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const result = run("git", args, cwd, extraEnv);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

function gitSucceeds(cwd: string, args: string[]): boolean {
  return run("git", args, cwd).status === 0;
}

function write(repoPath: string, relativePath: string, contents: string): void {
  const fullPath = join(repoPath, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents);
}

function configureUser(repoPath: string): void {
  git(repoPath, ["config", "user.name", "Tracer Test"]);
  git(repoPath, ["config", "user.email", "tracer@example.test"]);
}

type Fixture = {
  base: string;
  remote: string;
  seed: string;
  clone: string;
  defaultBranch: string;
};

function createFixture(options: { defaultBranch?: string; cloneDirName?: string } = {}): Fixture {
  const defaultBranch = options.defaultBranch ?? "master";
  const base = mkdtempSync(join(tmpdir(), "from-issue-preflight-"));
  sandboxes.push(base);
  const remote = join(base, "remote.git");
  git(base, ["init", "--bare", `--initial-branch=${defaultBranch}`, remote]);

  const seed = join(base, "seed");
  mkdirSync(seed);
  git(seed, ["init", `--initial-branch=${defaultBranch}`]);
  configureUser(seed);
  write(seed, "shared.txt", "base\n");
  git(seed, ["add", "--", "shared.txt"]);
  git(seed, ["commit", "-m", "base"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", defaultBranch]);

  const clone = join(base, options.cloneDirName ?? "clone");
  git(base, ["clone", remote, clone]);
  configureUser(clone);
  return { base, remote, seed, clone, defaultBranch };
}

function sortedChangedPaths(files: Array<{ path: string }>): string[] {
  return files.map((file) => file.path).sort();
}

describe("from-issue preflight", () => {
  test("fetches, prunes, resolves a non-main default branch, and reports existing branch/PR state", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { seed, clone } = fixture;

    // Publish a temporary remote branch, then prune it from the remote and add a new base commit.
    git(seed, ["checkout", "-b", "temporary-remote"]);
    write(seed, "temp.txt", "temp\n");
    git(seed, ["add", "--", "temp.txt"]);
    git(seed, ["commit", "-m", "temporary branch"]);
    git(seed, ["push", "origin", "temporary-remote"]);
    git(seed, ["checkout", "master"]);
    git(clone, ["fetch", "origin"]);
    expect(gitSucceeds(clone, ["show-ref", "--verify", "--quiet", "refs/remotes/origin/temporary-remote"])).toBe(true);

    git(seed, ["push", "origin", "--delete", "temporary-remote"]);
    write(seed, "remote-update.txt", "remote update\n");
    git(seed, ["add", "--", "remote-update.txt"]);
    git(seed, ["commit", "-m", "remote update"]);
    git(seed, ["push", "origin", "master"]);
    const remoteTip = git(seed, ["rev-parse", "HEAD"]);

    // Force default-branch resolution to consult the remote, not a local origin/HEAD assumption.
    git(clone, ["remote", "set-head", "origin", "-d"]);
    expect(gitSucceeds(clone, ["show-ref", "--verify", "--quiet", "refs/remotes/origin/HEAD"])).toBe(false);

    const result = preflightRepository(clone, {
      issueNumber: 42,
      branch: "42-harden",
      findExistingPullRequest: (branch) => ({ number: 99, headRefName: branch, headSha: "a".repeat(40) }),
    });

    expect(result.defaultBranch).toBe("master");
    expect(result.baseRef).toBe("refs/remotes/origin/master");
    expect(result.baseCommit).toBe(remoteTip);
    expect(result.currentBranch).toBe("master");
    expect(result.localIssueBranchExists).toBe(false);
    expect(result.remoteIssueBranchExists).toBe(false);
    expect(result.existingPullRequest).toEqual({ number: 99, headRefName: "42-harden", headSha: "a".repeat(40) });
    expect(gitSucceeds(clone, ["show-ref", "--verify", "--quiet", "refs/remotes/origin/temporary-remote"])).toBe(false);
    expect(gitSucceeds(clone, ["show-ref", "--verify", "--quiet", "refs/heads/42-harden"])).toBe(false);
  });

  test("detects an existing issue PR through the gh runner contract", () => {
    const calls: Array<[string, string[]]> = [];
    const found = detectExistingPullRequest("3-harden", {
      repo: "ptstory/tracer-workflow",
      run: (command, args) => {
        calls.push([command, args]);
        return JSON.stringify([{ number: 12, headRefName: "3-harden", headRefOid: "b".repeat(40) }]);
      },
    });
    expect(found).toEqual({ number: 12, headRefName: "3-harden", headSha: "b".repeat(40) });
    expect(calls).toEqual([
      ["gh", ["pr", "list", "--state", "open", "--head", "3-harden", "--json", "number,headRefName,headRefOid", "--repo", "ptstory/tracer-workflow"]],
    ]);
    expect(detectExistingPullRequest("3-harden", { run: () => "[]" })).toBeNull();
    expect(() => detectExistingPullRequest("3-harden", { run: () => "not json" })).toThrow("gh pr list returned invalid JSON");
  });

  test("fails closed when the remote or its default branch cannot be resolved", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const noRemote = join(fixture.base, "no-remote");
    mkdirSync(noRemote);
    git(noRemote, ["init", "--initial-branch=master"]);
    configureUser(noRemote);
    write(noRemote, "file.txt", "x\n");
    git(noRemote, ["add", "--", "file.txt"]);
    git(noRemote, ["commit", "-m", "base"]);

    expect(() => preflightRepository(noRemote, { issueNumber: 1, branch: "1-x" })).toThrow("git fetch --prune origin failed");
  });

  test("refuses unrelated tracked dirtiness with an actionable stop and no destructive cleanup", () => {
    const fixture = createFixture();
    const { clone } = fixture;
    write(clone, "shared.txt", "local edit\n");
    write(clone, "untracked-tool/state.txt", "tool\n");
    const headBefore = git(clone, ["rev-parse", "HEAD"]);
    const branchBefore = git(clone, ["symbolic-ref", "--short", "HEAD"]);

    const stopped = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(stopped.ok).toBe(false);
    if (!stopped.ok) {
      expect(stopped.outcome).toBe("dirty-tracked-unrelated");
      expect(stopped.detail).toContain("shared.txt");
      expect(stopped.detail).toContain("explicit authorization");
      expect(stopped.nextAction).toContain("no reset, stash, or clean was performed");
    }

    const allowedButWrongBranch = ensureIssueBranch(clone, {
      issueNumber: 3,
      branch: "3-harden",
      allowTrackedChanges: true,
    });
    expect(allowedButWrongBranch.ok).toBe(false);
    if (!allowedButWrongBranch.ok) {
      expect(allowedButWrongBranch.outcome).toBe("dirty-tracked-unrelated");
      expect(allowedButWrongBranch.detail).toContain("not an authorized continuation");
    }

    expect(git(clone, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(clone, ["symbolic-ref", "--short", "HEAD"])).toBe(branchBefore);
    expect(readFileSync(join(clone, "shared.txt"), "utf8")).toBe("local edit\n");
    expect(readFileSync(join(clone, "untracked-tool/state.txt"), "utf8")).toBe("tool\n");
    expect(gitSucceeds(clone, ["show-ref", "--verify", "--quiet", "refs/heads/3-harden"])).toBe(false);
  });

  test("creates the issue branch from the current remote base and never commits on the default branch", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { seed, clone } = fixture;
    const localDefaultBefore = git(clone, ["rev-parse", "refs/heads/master"]);

    write(seed, "remote-base.txt", "remote base\n");
    git(seed, ["add", "--", "remote-base.txt"]);
    git(seed, ["commit", "-m", "advance remote base"]);
    git(seed, ["push", "origin", "master"]);
    const remoteBase = git(seed, ["rev-parse", "HEAD"]);
    expect(remoteBase).not.toBe(localDefaultBefore);

    const refusedGuard = assertCommitTargetAllowed(clone, { defaultBranch: "master", issueBranch: "3-harden" });
    expect(refusedGuard.ok).toBe(false);
    if (!refusedGuard.ok) expect(refusedGuard.reason).toBe("default-branch");

    write(clone, "early.txt", "should not commit\n");
    expect(() => commitExplicitPaths(clone, {
      paths: ["early.txt"],
      message: "must refuse",
      defaultBranch: "master",
      issueBranch: "3-harden",
    })).toThrow("refusing to commit directly on the default branch");
    rmSync(join(clone, "early.txt"));

    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.action).toBe("created");
    expect(ensured.branch).toBe("3-harden");
    expect(ensured.baseCommit).toBe(remoteBase);
    expect(ensured.headSha).toBe(remoteBase);
    expect(git(clone, ["symbolic-ref", "--short", "HEAD"])).toBe("3-harden");
    expect(git(clone, ["rev-parse", "refs/heads/3-harden"])).toBe(remoteBase);
    expect(git(clone, ["rev-parse", "refs/heads/master"])).toBe(localDefaultBefore);

    write(clone, "change.txt", "change\n");
    const committed = commitExplicitPaths(clone, {
      paths: ["change.txt"],
      message: "implement issue",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });
    expect(committed).not.toBe(remoteBase);
    expect(git(clone, ["rev-parse", "refs/heads/3-harden"])).toBe(committed);
    expect(git(clone, ["rev-parse", "refs/heads/master"])).toBe(localDefaultBefore);
    expect(assertCommitTargetAllowed(clone, { defaultBranch: "master", issueBranch: "3-harden" }).ok).toBe(true);
  });

  test("resumes an interrupted authorized continuation without colliding or starting over from the default branch", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { clone } = fixture;
    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);

    write(clone, "initial.txt", "initial\n");
    commitExplicitPaths(clone, {
      paths: ["initial.txt"],
      message: "initial issue work",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });

    // Simulate an interrupted run: tracked worktree edit plus untracked tool state.
    write(clone, "initial.txt", "interrupted edit\n");
    write(clone, ".serena/notes.txt", "tool state\n");
    const headBefore = git(clone, ["rev-parse", "HEAD"]);

    const refusedWithoutExplicitAllow = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(refusedWithoutExplicitAllow.ok).toBe(false);
    if (!refusedWithoutExplicitAllow.ok) expect(refusedWithoutExplicitAllow.outcome).toBe("dirty-tracked-unrelated");
    expect(readFileSync(join(clone, "initial.txt"), "utf8")).toBe("interrupted edit\n");
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(headBefore);

    const resumed = ensureIssueBranch(clone, {
      issueNumber: 3,
      branch: "3-harden",
      allowTrackedChanges: true,
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.action).toBe("resumed");
    expect(resumed.detail).toContain("authorized continuation");
    expect(resumed.headSha).toBe(headBefore);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(readFileSync(join(clone, "initial.txt"), "utf8")).toBe("interrupted edit\n");
    expect(readFileSync(join(clone, ".serena/notes.txt"), "utf8")).toBe("tool state\n");

    // Resume an existing local issue branch from the default branch without recreating it from base.
    const continued = commitExplicitPaths(clone, {
      paths: ["initial.txt"],
      message: "finish interrupted work",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });
    git(clone, ["checkout", "master"]);
    const resumedFromDefault = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(resumedFromDefault.ok).toBe(true);
    if (!resumedFromDefault.ok) return;
    expect(resumedFromDefault.action).toBe("resumed");
    expect(resumedFromDefault.headSha).toBe(continued);
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(continued);
    expect(readFileSync(join(clone, "initial.txt"), "utf8")).toBe("interrupted edit\n");
  });

  test("stages only explicit files and keeps untracked tool, cache, and agent directories out of commits and evidence", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { clone } = fixture;
    write(clone, ".serena/cache/cache.txt", "cache\n");
    write(clone, "node_modules/pkg/index.js", "module\n");
    write(clone, "cache-local/scratch.txt", "scratch\n");

    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(existsSync(join(clone, ".serena/cache/cache.txt"))).toBe(true);

    write(clone, "src/a.ts", "export const a = 1;\n");
    write(clone, "src/b.ts", "export const b = 2;\n");
    write(clone, "notes.md", "not staged\n");

    expect(() => commitExplicitPaths(clone, {
      paths: [".serena"],
      message: "reject directory",
      defaultBranch: "master",
      issueBranch: "3-harden",
    })).toThrow("files, not directories");
    expect(() => commitExplicitPaths(clone, {
      paths: ["../escape.txt"],
      message: "reject escape",
      defaultBranch: "master",
      issueBranch: "3-harden",
    })).toThrow("escapes the repository");

    const committed = commitExplicitPaths(clone, {
      paths: ["src/a.ts", "src/b.ts"],
      message: "add explicit source files",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });

    const committedFiles = git(clone, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", committed])
      .split("\0")
      .filter(Boolean)
      .sort();
    expect(committedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    const status = git(clone, ["status", "--porcelain=v1", "--untracked-files=all"]);
    expect(status).toContain("?? .serena/cache/cache.txt");
    expect(status).toContain("?? node_modules/pkg/index.js");
    expect(status).toContain("?? cache-local/scratch.txt");
    expect(status).toContain("?? notes.md");

    const bundle = generateEvidenceBundle(clone, {
      issueNumber: 3,
      baseRef: "refs/remotes/origin/master",
      defaultBranch: "master",
    });
    expect(sortedChangedPaths(bundle.changedFiles)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(bundle.changedFilesLine).toBe("- Changed files (final diff): A src/a.ts, A src/b.ts");
    expect(bundle.changedFilesLine).not.toContain(".serena");
    expect(bundle.changedFilesLine).not.toContain("node_modules");
    expect(bundle.changedFilesLine).not.toContain("cache-local");
    expect(bundle.changedFilesLine).not.toContain("notes.md");
    expect(bundle.untracked.map((entry) => entry.path)).toEqual(expect.arrayContaining([
      ".serena/cache/cache.txt",
      "node_modules/pkg/index.js",
      "cache-local/scratch.txt",
      "notes.md",
    ]));
    expect(bundle.workingTreeClean).toBe(true);
  });

  test("regenerates the PR body and evidence from the final diff after conflict resolution on rebase", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { seed, clone } = fixture;
    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    write(clone, "shared.txt", "branch change\n");
    write(clone, "pre-rebase-only.txt", "temporary\n");
    const oldHead = commitExplicitPaths(clone, {
      paths: ["shared.txt", "pre-rebase-only.txt"],
      message: "branch work",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });
    const oldBundle = generateEvidenceBundle(clone, {
      issueNumber: 3,
      baseRef: "refs/remotes/origin/master",
      defaultBranch: "master",
    });
    expect(sortedChangedPaths(oldBundle.changedFiles)).toEqual(["pre-rebase-only.txt", "shared.txt"]);
    const details = {
      headSha: oldHead,
      briefWrittenAgainst: "none recorded",
      testNodeIds: `test node IDs verified at pre-rebase head ${oldHead}`,
      verification: `bun test (pre-rebase head ${oldHead})`,
      beforeAfter: "not applicable",
      additionalLines: ["- Harness: test"],
    };
    const previousBody = `Closes #3\n\n## Summary\n\n\`\`\`text\nold\n\`\`\`\n\n${renderEvidenceSection(oldBundle, details)}\n\n## Merge Danger\n\nDoor: two-way\n\nBlast Radius: test\n\n## Docs\n\ntest docs\n`;
    expect(extractEvidenceHeadSha(previousBody)).toBe(oldHead);
    expect(extractChangedFilesLine(previousBody)).toContain("pre-rebase-only.txt");

    // Advance the remote default branch with a conflicting change.
    git(seed, ["pull", "--ff-only", "origin", "master"]);
    write(seed, "shared.txt", "remote change\n");
    write(seed, "remote-only.txt", "remote\n");
    git(seed, ["add", "--", "shared.txt", "remote-only.txt"]);
    git(seed, ["commit", "-m", "remote change"]);
    git(seed, ["push", "origin", "master"]);

    const rebasedBase = fetchAndResolveBase(clone, { remote: "origin" });
    expect(rebasedBase.defaultBranch).toBe("master");
    const rebase = run("git", ["rebase", rebasedBase.baseRef], clone, { GIT_EDITOR: "true" });
    expect(rebase.status).not.toBe(0);
    expect(git(clone, ["status", "--porcelain=v1"])).toContain("UU shared.txt");

    // Resolve the conflict by dropping the temporary file, then continue the rebase.
    write(clone, "shared.txt", "resolved\n");
    git(clone, ["add", "--", "shared.txt"]);
    git(clone, ["rm", "-f", "--", "pre-rebase-only.txt"]);
    const continued = run("git", ["rebase", "--continue"], clone, { GIT_EDITOR: "true" });
    expect(continued.status).toBe(0);
    const newHead = git(clone, ["rev-parse", "HEAD"]);
    expect(newHead).not.toBe(oldHead);
    expect(git(clone, ["diff", "--name-status", "--find-renames", `${rebasedBase.baseRef}...HEAD`])).toBe("M\tshared.txt");

    expect(() => regeneratePrBodyAfterHistoryChange({
      repoPath: clone,
      issueNumber: 3,
      baseRef: rebasedBase.baseRef,
      defaultBranch: "master",
      previousBody,
      details,
    })).toThrow(`stale evidence details for head ${oldHead}`);
    expect(() => renderEvidenceSection(oldBundle, { ...details, headSha: "" }))
      .toThrow("evidence details must carry the 40-character head SHA");

    const freshDetails = {
      ...details,
      headSha: newHead,
      testNodeIds: `test node IDs verified at settled head ${newHead}`,
      verification: `bun test (settled head ${newHead})`,
    };
    const regenerated = regeneratePrBodyAfterHistoryChange({
      repoPath: clone,
      issueNumber: 3,
      baseRef: rebasedBase.baseRef,
      defaultBranch: "master",
      previousBody,
      details: freshDetails,
    });
    expect(regenerated.previousHeadSha).toBe(oldHead);
    expect(regenerated.previousChangedFilesLine).toContain("pre-rebase-only.txt");
    expect(regenerated.bundle.headSha).toBe(newHead);
    expect(sortedChangedPaths(regenerated.bundle.changedFiles)).toEqual(["shared.txt"]);
    expect(regenerated.bundle.changedFilesLine).toBe("- Changed files (final diff): M shared.txt");
    expect(regenerated.body).toContain(`- Head SHA: ${newHead}`);
    expect(regenerated.body).toContain("- Changed files (final diff): M shared.txt");
    expect(regenerated.body).toContain(`- Verification: bun test (settled head ${newHead})`);
    expect(regenerated.body).toContain(`- Test node IDs exercising changed paths: test node IDs verified at settled head ${newHead}`);
    expect(regenerated.body).not.toContain(oldHead);
    expect(regenerated.body).not.toContain("pre-rebase-only.txt");
    expect(regenerated.body).toContain("Closes #3");
    expect(regenerated.body).toContain("## Summary");
    expect(regenerated.body).toContain("Door: two-way");
    expect(regenerated.body).toContain("## Docs");
    expect(regenerated.body).toContain("- Harness: test");
    expect(regenerated.regenerated).toBe(true);
    expect(extractEvidenceHeadSha(regenerated.body)).toBe(newHead);
    expect(isEvidenceBundleCurrent(oldBundle, clone)).toBe(false);
    expect(isEvidenceBundleCurrent(regenerated.bundle, clone)).toBe(true);
    expect(() => renderEvidenceSection(regenerated.bundle, details)).toThrow(`stale evidence details for head ${oldHead}`);

    // Confirm the changed-file list matches the actual final diff independently.
    const independent = git(clone, ["diff", "--name-only", `${rebasedBase.baseRef}...HEAD`]).split(/\r?\n/).filter(Boolean);
    expect(sortedChangedPaths(regenerated.bundle.changedFiles)).toEqual(independent.sort());
  });

  test("uses argument-based git invocation for metacharacter paths and branch names", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const weirdPath = join(fixture.base, "repo $(touch pwned); touch PWNED");
    git(fixture.base, ["clone", fixture.remote, weirdPath]);
    configureUser(weirdPath);
    const branch = "issue-3;touch-pwned";

    const ensured = ensureIssueBranch(weirdPath, { issueNumber: 3, branch });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.branch).toBe(branch);
    write(weirdPath, "file.ts", "export {};\n");
    const committed = commitExplicitPaths(weirdPath, {
      paths: ["file.ts"],
      message: "metacharacter safe commit",
      defaultBranch: "master",
      issueBranch: branch,
    });
    expect(committed).toBe(git(weirdPath, ["rev-parse", "HEAD"]));
    expect(existsSync(join(fixture.base, "pwned"))).toBe(false);
    expect(existsSync(join(fixture.base, "PWNED"))).toBe(false);
    expect(existsSync(join(weirdPath, "pwned"))).toBe(false);
    expect(existsSync(join(weirdPath, "PWNED"))).toBe(false);

    const source = readFileSync(fileURLToPath(new URL("./from-issue-preflight.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/(?<!\.)\bexecSync?\b|\bexecFileSync?\b/);
    expect(source).not.toContain("shell: true");
    expect(source).not.toContain("origin/main");
  });

  test("treats explicit commit paths literally and leaves unrelated matching files untracked", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { clone } = fixture;
    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    write(clone, "source*.txt", "intended literal path\n");
    write(clone, "source-extra.txt", "unrelated untracked file\n");
    write(clone, " lead.txt", "leading whitespace filename\n");
    write(clone, " lead-extra.txt", "unrelated leading whitespace file\n");
    const committed = commitExplicitPaths(clone, {
      paths: ["source*.txt", " lead.txt"],
      message: "commit only literal wildcard and leading-whitespace paths",
      defaultBranch: "master",
      issueBranch: "3-harden",
    });

    expect(committed).toBe(git(clone, ["rev-parse", "HEAD"]));
    const committedTree = run(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", committed],
      clone,
    );
    expect(committedTree.status).toBe(0);
    const committedFiles = committedTree.stdout.split("\0").filter(Boolean);
    expect(committedFiles.sort()).toEqual([" lead.txt", "source*.txt"].sort());
    const status = run(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      clone,
    );
    expect(status.status).toBe(0);
    expect(status.stdout.split("\0").filter(Boolean).sort()).toEqual(
      ["??  lead-extra.txt", "?? source-extra.txt"].sort(),
    );
    expect(readFileSync(join(clone, "source-extra.txt"), "utf8")).toBe("unrelated untracked file\n");
    expect(readFileSync(join(clone, " lead-extra.txt"), "utf8")).toBe("unrelated leading whitespace file\n");
  });

  test("refuses an authorized dirty continuation when the requested branch is the default branch", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { clone } = fixture;
    write(clone, "shared.txt", "local edit on default branch\n");
    const headBefore = git(clone, ["rev-parse", "HEAD"]);
    const branchBefore = git(clone, ["symbolic-ref", "--short", "HEAD"]);

    const stopped = ensureIssueBranch(clone, {
      issueNumber: 3,
      branch: "master",
      allowTrackedChanges: true,
    });
    expect(stopped.ok).toBe(false);
    if (!stopped.ok) {
      expect(stopped.outcome).toBe("issue-branch-is-default");
      expect(stopped.detail).toContain("is the default branch");
    }

    const script = fileURLToPath(new URL("./from-issue-preflight.ts", import.meta.url));
    const cli = spawnSync(process.execPath, [
      script, "preflight", clone, "--issue", "3", "--branch", "master", "--allow-tracked-changes", "--json",
    ], { encoding: "utf8", shell: false });
    expect(cli.status).toBe(1);
    const cliPayload = JSON.parse(cli.stdout) as { ok: boolean; outcome: string };
    expect(cliPayload.ok).toBe(false);
    expect(cliPayload.outcome).toBe("issue-branch-is-default");

    expect(git(clone, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(clone, ["symbolic-ref", "--short", "HEAD"])).toBe(branchBefore);
    expect(readFileSync(join(clone, "shared.txt"), "utf8")).toBe("local edit on default branch\n");
  });

  test("fetches the resolved default-branch tip even when the configured fetch refspec is narrowed", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const { seed, clone } = fixture;
    const staleBase = git(clone, ["rev-parse", "refs/remotes/origin/master"]);

    git(seed, ["checkout", "-b", "other"]);
    write(seed, "other.txt", "other branch\n");
    git(seed, ["add", "--", "other.txt"]);
    git(seed, ["commit", "-m", "other branch"]);
    git(seed, ["push", "origin", "other"]);
    git(seed, ["checkout", "master"]);

    git(clone, ["config", "--unset-all", "remote.origin.fetch"]);
    git(clone, ["config", "--add", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"]);
    git(clone, ["fetch", "--prune", "origin"]);
    expect(git(clone, ["rev-parse", "refs/remotes/origin/master"])).toBe(staleBase);

    write(seed, "advanced.txt", "advance default branch\n");
    git(seed, ["add", "--", "advanced.txt"]);
    git(seed, ["commit", "-m", "advance default branch"]);
    git(seed, ["push", "origin", "master"]);
    const remoteTip = git(seed, ["rev-parse", "HEAD"]);
    expect(remoteTip).not.toBe(staleBase);

    const preflight = preflightRepository(clone, { issueNumber: 3, branch: "3-harden" });
    expect(preflight.defaultBranch).toBe("master");
    expect(preflight.baseCommit).toBe(remoteTip);
    expect(git(clone, ["rev-parse", "refs/remotes/origin/master"])).toBe(remoteTip);

    const ensured = ensureIssueBranch(clone, { issueNumber: 3, branch: "3-harden" });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.action).toBe("created");
    expect(ensured.baseCommit).toBe(remoteTip);
    expect(ensured.headSha).toBe(remoteTip);
    expect(git(clone, ["rev-parse", "refs/heads/3-harden"])).toBe(remoteTip);
  });

  test("CLI preflight transitions to the issue branch and evidence reports the final diff", () => {
    const fixture = createFixture({ defaultBranch: "master" });
    const script = fileURLToPath(new URL("./from-issue-preflight.ts", import.meta.url));
    const preflight = spawnSync(process.execPath, [
      script, "preflight", fixture.clone, "--issue", "7", "--branch", "7-cli", "--json",
    ], { encoding: "utf8", shell: false });
    expect(preflight.status).toBe(0);
    const preflightPayload = JSON.parse(preflight.stdout) as { ok: boolean; action: string; branch: string };
    expect(preflightPayload.ok).toBe(true);
    expect(preflightPayload.action).toBe("created");
    expect(preflightPayload.branch).toBe("7-cli");

    write(fixture.clone, "cli-change.txt", "cli\n");
    commitExplicitPaths(fixture.clone, {
      paths: ["cli-change.txt"],
      message: "cli change",
      defaultBranch: "master",
      issueBranch: "7-cli",
    });
    const evidence = spawnSync(process.execPath, [
      script, "evidence", fixture.clone, "--issue", "7", "--base", "refs/remotes/origin/master", "--default-branch", "master", "--json",
    ], { encoding: "utf8", shell: false });
    expect(evidence.status).toBe(0);
    const bundle = JSON.parse(evidence.stdout) as { closingReference: string; changedFiles: Array<{ status: string; path: string }> };
    expect(bundle.closingReference).toBe("Closes #7");
    expect(bundle.changedFiles).toEqual([{ status: "A", path: "cli-change.txt" }]);
  });
});
