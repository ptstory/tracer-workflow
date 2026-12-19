import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("community health reporting", () => {
  test("preserves the canonical Contributor Covenant 2.1 pledge and attribution", () => {
    const policy = read("CODE_OF_CONDUCT.md").replace(/\s+/g, " ");
    const canonical = readFileSync(resolve(root, "scripts/fixtures/contributor-covenant-2.1.md"), "utf8").replace(/\s+/g, " ");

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
    const canonicalAttribution = canonical.slice(canonical.indexOf("## Attribution"));
    expect(policy).toContain(canonicalAttribution.replaceAll("(https://www.contributor-covenant.org)", "[homepage]")
      .replaceAll("(https://www.contributor-covenant.org/version/2/1/code_of_conduct.html)", "[v2.1]")
      .replace("Mozilla’s", "Mozilla's")
      .replace("(https://github.com/mozilla/diversity)", "[Mozilla CoC]")
      .replace("(https://www.contributor-covenant.org/faq)", "[FAQ]")
      .replace("(https://www.contributor-covenant.org/translations)", "[translations]"));
  });
});
