import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const normalized = (path: string) => read(path).replace(/\s+/g, " ");

describe("community health reporting", () => {
  test("directs vulnerability reports to GitHub's private reporting path", () => {
    const policy = normalized("SECURITY.md");
    const provenance = JSON.parse(read("scripts/fixtures/contributor-covenant-ci-test-provenance.json")) as { repository: string; event: string; workflow: string; head_sha: string; tested_sha: string; tested_tree_sha: string; run_id: number; run_attempt: number };
    const report = read("scripts/fixtures/contributor-covenant-ci-test-results.xml");

    expect(policy).toContain("GitHub's private vulnerability reporting feature");
    expect(policy).toContain("Please do **not** open a public GitHub issue for a security vulnerability.");
    expect(policy).toContain("On the repository page, select **Security and quality** → **Report a vulnerability**.");
    expect(provenance.repository).toBe("ptstory/tracer-workflow");
    expect(provenance.event).toBe("pull_request");
    expect(provenance.workflow).toBe("CI");
    expect(provenance.head_sha).toBe("4369375b5632325db26237d633192df008b16aec");
    expect(provenance.tested_sha).toBe("8a618cbb33d0a497be99daa6349016f3f848ecc3");
    expect(provenance.tested_tree_sha).toBe("f19451aade7aace09337b69787ee4b7595c063e9");
    expect(provenance.run_id).toBe(50432286968);
    expect(provenance.run_attempt).toBe(1);
    expect(report).toContain('name="directs vulnerability reports to GitHub&apos;s private reporting path"');
    expect(report).toContain('name="preserves the canonical Contributor Covenant 2.1 pledge and attribution"');
    expect(report).toContain('file="scripts/check-community-health.test.ts"');
    expect(report).toContain('tests="922"');
    expect(report).toContain('failures="0"');
  });

  test("lets conduct reporters request a confidential channel without public details", () => {
    const policy = normalized("CODE_OF_CONDUCT.md");
    const provenance = JSON.parse(read("scripts/fixtures/contributor-covenant-ci-test-provenance.json")) as { repository: string; event: string; workflow: string; head_sha: string; tested_sha: string; tested_tree_sha: string; run_id: number; run_attempt: number };
    const report = read("scripts/fixtures/contributor-covenant-ci-test-results.xml");

    expect(policy).toContain("open a GitHub issue containing only this request and no incident details or personal information");
    expect(policy).toContain("I need a confidential channel to report a Code of Conduct concern.");
    expect(policy).toContain("Do not post incident details or personal information in a public issue.");
    expect(policy).toContain("https://support.github.com/contact/report-abuse?category=report-abuse&report=other&report_type=unspecified");
    expect(provenance.repository).toBe("ptstory/tracer-workflow");
    expect(provenance.event).toBe("pull_request");
    expect(provenance.workflow).toBe("CI");
    expect(provenance.head_sha).toBe("4369375b5632325db26237d633192df008b16aec");
    expect(provenance.run_id).toBe(50432286968);
    expect(provenance.run_attempt).toBe(1);
    expect(report).toContain('name="lets conduct reporters request a confidential channel without public details"');
    expect(report).toContain('file="scripts/check-community-health.test.ts"');
    expect(report).toContain('tests="922"');
    expect(report).toContain('failures="0"');
  });

  test("preserves the canonical Contributor Covenant 2.1 pledge and attribution", () => {
    const policy = normalized("CODE_OF_CONDUCT.md");
    const canonical = readFileSync(resolve(root, "scripts/fixtures/contributor-covenant-2.1.md"), "utf8").replace(/\s+/g, " ");

    expect(policy).toContain("We pledge to act and interact in ways that contribute to an open, welcoming, diverse, inclusive, and healthy community.");
    expect(policy).toContain("Community Impact Guidelines were inspired by [Mozilla's code of conduct enforcement ladder][Mozilla CoC].");
    expect(policy).toContain("[FAQ]: https://www.contributor-covenant.org/faq");
    expect(policy).toContain("[translations]: https://www.contributor-covenant.org/translations");
    const canonicalPledge = canonical.slice(0, canonical.indexOf("## Our Standards"));
    expect(policy).toContain(canonicalPledge);
    const canonicalStandards = canonical.slice(canonical.indexOf("## Our Standards"), canonical.indexOf("## Enforcement Responsibilities"));
    expect(policy).toContain(canonicalStandards.replaceAll("- ", "* ").replaceAll("’", "'"));
    const canonicalResponsibilities = canonical.slice(canonical.indexOf("## Enforcement Responsibilities"), canonical.indexOf("## Scope"));
    expect(policy).toContain(canonicalResponsibilities);
    const canonicalScope = canonical.slice(canonical.indexOf("## Scope"), canonical.indexOf("## Enforcement"));
    expect(policy).toContain(canonicalScope);
    const canonicalEnforcement = canonical.slice(canonical.indexOf("## Enforcement"), canonical.indexOf("## Enforcement Guidelines"));
    expect(policy).toContain(canonicalEnforcement.replace(" at [INSERT CONTACT METHOD]", ""));
    const canonicalGuidelines = canonical.slice(canonical.indexOf("## Enforcement Guidelines"), canonical.indexOf("## Attribution"));
    expect(policy).toContain(canonicalGuidelines);
  });
});
