type ClosingIssueReference = {
  number: number;
  repository: {
    name: string;
    owner: { login: string };
  };
};

type GoverningIssueClassification =
  | { kind: "valid"; issueNumber: number }
  | { kind: "missing" }
  | { kind: "malformed"; detail: string }
  | { kind: "ambiguous"; issueNumbers: number[] }
  | { kind: "unsupported"; repositories: string[] };

type ParsedBodyReferences = { kind: "valid"; references: BodyClosingReference[] } | { kind: "malformed"; detail: string };

type BodyClosingReference = { issueNumber: number; repository: string };

function parseBodyClosingReferences(body: string, repository: string): ParsedBodyReferences {
  const references: BodyClosingReference[] = [];
  let fence: { character: string; length: number } | null = null;
  const lines: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    const fenceMarker = trimmedLine.match(/^(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMarker && fenceMarker[1][0] === fence.character && fenceMarker[1].length >= fence.length && /^(`+|~+)\s*$/.test(trimmedLine)) fence = null;
      continue;
    }
    if (fenceMarker) {
      fence = { character: fenceMarker[1][0], length: fenceMarker[1].length };
      continue;
    }
    if (/^\s*>/.test(line) || /^\s*(?:example|for example|e\.g\.)\s*:/i.test(line)) continue;
    lines.push(line.replace(/`[^`]*`/g, ""));
  }
  if (fence) return { kind: "malformed", detail: "pull request body contains an unclosed fenced code block" };

  const text = lines.join("\n");
  const keywordPattern = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b\s*:?\s+/gi;
  const targetPattern = /^(?:https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(issues|pull)\/(\d+)|([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)|#(\d+))/i;
  for (const match of text.matchAll(keywordPattern)) {
    const remainder = text.slice(match.index! + match[0].length);
    const target = remainder.match(targetPattern);
    if (!target) {
      const lineRemainder = remainder.split("\n", 1)[0];
      return { kind: "malformed", detail: `unrecognized closing reference near ${match[0].trim()}${lineRemainder ? ` ${lineRemainder}` : ""}` };
    }
    const suffix = remainder.slice(target[0].length, target[0].length + 1);
    if (/[A-Za-z0-9_/#]/.test(suffix)) return { kind: "malformed", detail: `unrecognized closing reference target ${target[0]}` };
    const issueNumber = Number(target[4] ?? target[7] ?? target[8]);
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) return { kind: "malformed", detail: "pull request body contains an invalid closing issue number" };
    if (target[3]?.toLowerCase() === "pull") return { kind: "malformed", detail: `closing target ${target[0]} is a pull request, not an issue` };
    const ownerRepository = target[1] && target[2] ? `${target[1]}/${target[2]}` : target[5] && target[6] ? `${target[5]}/${target[6]}` : repository;
    references.push({ issueNumber, repository: ownerRepository });
  }
  return { kind: "valid", references };
}

function classifyGoverningIssueReferences(value: unknown, repository: string, body: unknown): GoverningIssueClassification {
  if (typeof body !== "string") return { kind: "malformed", detail: "pull request body is unavailable or malformed" };
  if (!Array.isArray(value)) return { kind: "malformed", detail: "closing issue references are not a list" };

  const parsedBodyReferences = parseBodyClosingReferences(body, repository);
  if (parsedBodyReferences.kind === "malformed") return parsedBodyReferences;
  const bodyReferences = parsedBodyReferences.references;
  if (bodyReferences.length === 0) return { kind: "missing" };
  if (bodyReferences.length > 1) {
    return { kind: "ambiguous", issueNumbers: bodyReferences.map(({ issueNumber }) => issueNumber).sort((left, right) => left - right) };
  }

  const [bodyReference] = bodyReferences;
  if (bodyReference.repository.toLowerCase() !== repository.toLowerCase()) {
    return { kind: "unsupported", repositories: [bodyReference.repository] };
  }

  const references: ClosingIssueReference[] = [];
  for (const [index, candidate] of value.entries()) {
    if (!candidate || typeof candidate !== "object") {
      return { kind: "malformed", detail: `closing issue reference ${index} is not an object` };
    }
    const reference = candidate as Partial<ClosingIssueReference>;
    if (!Number.isSafeInteger(reference.number) || (reference.number ?? 0) <= 0 || !reference.repository ||
      typeof reference.repository.name !== "string" || reference.repository.name.trim() === "" ||
      !reference.repository.owner || typeof reference.repository.owner.login !== "string" || reference.repository.owner.login.trim() === "") {
      return { kind: "malformed", detail: `closing issue reference ${index} has incomplete identity` };
    }
    references.push(reference as ClosingIssueReference);
  }

  const expectedRepository = repository.toLowerCase();
  const inRepositoryNumbers = [...new Set(references
    .filter(({ repository: referenceRepository }) => `${referenceRepository.owner.login}/${referenceRepository.name}`.toLowerCase() === expectedRepository)
    .map(({ number }) => number))].sort((left, right) => left - right);
  if (inRepositoryNumbers.length > 1) return { kind: "ambiguous", issueNumbers: inRepositoryNumbers };
  if (references.length === 0) {
    return { kind: "malformed", detail: `pull request body closes #${bodyReference.issueNumber}, but GitHub reports no matching in-repository closing issue reference` };
  }
  if (inRepositoryNumbers.length === 0) {
    const unsupportedRepositories = [...new Set(references.map(({ repository: referenceRepository }) => `${referenceRepository.owner.login}/${referenceRepository.name}`))].sort((left, right) => left.localeCompare(right));
    return { kind: "unsupported", repositories: unsupportedRepositories };
  }
  if (!inRepositoryNumbers.includes(bodyReference.issueNumber)) {
    return { kind: "malformed", detail: `pull request body closes #${bodyReference.issueNumber}, but GitHub reports no matching in-repository closing issue reference` };
  }
  return { kind: "valid", issueNumber: bodyReference.issueNumber };
}

export { classifyGoverningIssueReferences };
export type { ClosingIssueReference, GoverningIssueClassification };
