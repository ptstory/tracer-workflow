type ContractIssue = { file: string; field: string; message: string };

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const contractBinding = [
  "Before evaluating scope, resolve the governing issue from GitHub's live PR `closingIssuesReferences` connection and verify the body target, repository, issue identity, and open state.",
  "A syntactically valid closing reference is necessary but insufficient.",
  "Reviewers must compare the live governing issue body, derived brief clarifications, actual changed-file list, and full diff.",
];

const promptBinding = [
  "resolve the governing issue from GitHub's live PR `closingIssuesReferences` connection and verify the body target, repository,",
  "issue body plus only brief clarifications explicitly marked as derived from it against the actual changed-file list and complete diff.",
  "Compare the issue's observable acceptance criteria with the actual changed-file list and complete diff.",
];

const exceptionRequirements = [
  "tracer-exception: v1",
  "category: trivial-docs | maintenance | emergency",
  "reason: <specific rationale>",
  "evidence: <inspectable URL or repository path>",
  "authorization: <trusted GitHub approval/comment/incident record URL>",
  "The PR's actual diff and file list must fit the category",
  "Missing, stale, untrusted, inaccessible, mismatched, or ambiguous evidence",
  "Material policy documentation, including this issue's workflow changes, is not trivial documentation.",
  "A valid exception changes neither the verdict schema nor merge authorization",
  "If the active review surface cannot inspect the issue, PR files/diff, or trusted approval record, classify the exception `blocked` or `needs-human`",
  "The reviewer must make positive and negative exception decisions from accessible independent evidence",
  "Repository-local documentation or CLI checks cannot prove another review surface ran those live reads",
];

export function issueBindingContractIssues(contractText: string, promptText: string): ContractIssue[] {
  const snippets = [
    ...contractBinding.map((snippet) => ["skills/review-gate/references/verdict-contract.md", snippet] as const),
    ...promptBinding.map((snippet) => ["skills/review-gate/PROMPT.md", snippet] as const),
  ];
  return snippets.flatMap(([file, snippet]) => normalizeWhitespace(file === "skills/review-gate/PROMPT.md" ? promptText : contractText).includes(normalizeWhitespace(snippet))
    ? []
    : [{ file, field: "live issue binding", message: `missing live issue-binding rule: ${snippet}` }]);
}

export function issueExceptionContractIssues(contractText: string, promptText: string, prBodyText: string): ContractIssue[] {
  const excerpts = [
    ["skills/review-gate/references/verdict-contract.md", contractText, exceptionRequirements],
    ["skills/review-gate/PROMPT.md", promptText, [] as string[]],
    ["skills/from-issue/references/pr-body-contract.md", prBodyText, ["tracer-exception: v1", "For a narrowly claimed exception, add one `tracer-exception: v1` block with category, reason, inspectable evidence, and a trusted authorization/verification record."]],
  ] as const;
  return excerpts.flatMap(([file, text, snippets]) => snippets.flatMap((snippet) => normalizeWhitespace(text).includes(normalizeWhitespace(snippet))
    ? []
    : [{ file, field: "verified exception", message: `missing independently verified exception rule: ${snippet}` }]));
}
