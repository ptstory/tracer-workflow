import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("community health reporting", () => {
  test("directs vulnerability reports to GitHub's private reporting path", () => {
    const policy = read("SECURITY.md");

    expect(policy).toMatch(/GitHub's private vulnerability\s+reporting feature/);
    expect(policy).toContain("Please do **not** open a public GitHub issue for a security vulnerability.");
    expect(policy).toMatch(/On the repository page, select \*\*Security and quality\*\* →\s+\*\*Report a vulnerability\*\*\./);
  });

  test("lets conduct reporters request a confidential channel without public details", () => {
    const policy = read("CODE_OF_CONDUCT.md");

    expect(policy).toContain("open a GitHub issue containing only this request");
    expect(policy).toContain("I need a confidential channel to report a Code of Conduct concern.");
    expect(policy).toContain("without incident details or personal information");
    expect(policy).toContain("https://support.github.com/contact/report-abuse?category=report-abuse&report=other&report_type=unspecified");
  });

  test("preserves the canonical Contributor Covenant 2.1 pledge and attribution", () => {
    const policy = read("CODE_OF_CONDUCT.md");

    expect(policy).toContain("We pledge to act and interact in ways that contribute to an open, welcoming, diverse, inclusive, and healthy community.");
    expect(policy).toContain("Community Impact Guidelines were inspired by [Mozilla's code of conduct enforcement ladder][Mozilla CoC].");
    expect(policy).toContain("[FAQ]: https://www.contributor-covenant.org/faq");
    expect(policy).toContain("[translations]: https://www.contributor-covenant.org/translations");
  });
});
