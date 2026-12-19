type Verdict = "needs-fix" | "merge-candidate" | "needs-human" | "blocked";

type GateComment = {
  verdict: Verdict;
  headSha: string;
  reviewRound: number;
  reviewedFiles: number;
  commentedAt: string;
  commentId: number | string | null;
  commentUrl: string | null;
  lastEditedAt: string;
  nextAction?: string;
  rebaselineReason?: string;
};

type Comment = { author: { login: string } | null; body: string; createdAt: string; id?: number | string | null; updatedAt?: string | null; url?: string | null };
type ReviewFinding = { targets: string[]; severity: string; finding: string };
type GateFindingRow = { severity: string; disposition: string; location: string; finding: string };
type ParseGateOptions = {
  pullRequestNumber?: number;
  trustedReviewerLogins?: readonly string[];
};

function reviewerLogins(allowedLogins: readonly string[] = (process.env.TRACER_REVIEWER_LOGINS ?? "").split(",")): Set<string> {
  const logins = new Set(allowedLogins.map((login) => login.trim().toLowerCase()).filter(Boolean));
  if (logins.size === 0) throw new Error("TRACER_REVIEWER_LOGINS must contain at least one reviewer login");
  return logins;
}

function trustedComments<Source extends Comment>(comments: Source[], options: ParseGateOptions = {}, onUntrustedComment = (login: string) => console.warn(`Ignoring review-gate comment from non-allowlisted author ${login}`)): Source[] {
  const logins = reviewerLogins(options.trustedReviewerLogins);
  return comments.filter((comment) => {
    if (!comment.body.startsWith("## review-gate:")) return false;
    if (comment.author?.login && logins.has(comment.author.login.toLowerCase())) return true;
    onUntrustedComment(comment.author?.login ?? "unknown");
    return false;
  });
}

const VALID_VERDICTS = new Set<Verdict>(["needs-fix", "merge-candidate", "needs-human", "blocked"]);
const BLOCKING_SET_REQUIRED_SINCE = "2026-09-01T12:23:47Z";
const NEXT_ACTION_REQUIRED_SINCE = "2026-09-26T20:18:26Z";

type ParseGateCommentResult =
  | { kind: "none" }
  | { kind: "invalid"; comment: Comment }
  | { kind: "parsed"; verdict: GateComment };

function parseIntegerField(body: string, field: string): number | null {
  const match = body.match(new RegExp(`^${field}:\\s*(\\d+)\\s*$`, "m"));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) ? value : null;
}

function validNextAction(verdict: Verdict, nextAction: string, headSha: string, pullRequestNumber?: number): boolean {
  if (verdict === "needs-fix") {
    const match = nextAction.match(/^from-pr-review https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)$/);
    return match !== null && (pullRequestNumber === undefined || Number(match[1]) === pullRequestNumber);
  }
  if (verdict === "merge-candidate") {
    const readyMatch = nextAction.match(/^gh pr ready (\d+)$/);
    const mergeMatch = nextAction.match(new RegExp(`^gh pr merge (\\d+) --squash --match-head-commit ${headSha}$`));
    return (readyMatch !== null && (pullRequestNumber === undefined || Number(readyMatch[1]) === pullRequestNumber)) ||
      (mergeMatch !== null && (pullRequestNumber === undefined || Number(mergeMatch[1]) === pullRequestNumber));
  }
  if (verdict === "needs-human") {
    const match = nextAction.match(/^gh pr view (\d+) --web$/);
    return match !== null && (pullRequestNumber === undefined || Number(match[1]) === pullRequestNumber);
  }
  const checksMatch = nextAction.match(/^gh pr checks (\d+)$/);
  return (checksMatch !== null && (pullRequestNumber === undefined || Number(checksMatch[1]) === pullRequestNumber)) ||
    /^gh (?:api \S+|pr view \d+(?: --web)?|run view \d+(?: --log)?|variable get \S+(?: -R \S+)?)$/.test(nextAction);
}

function parseGateBody(body: string, commentedAt?: string, options: ParseGateOptions = {}): Omit<GateComment, "commentedAt" | "commentId" | "commentUrl" | "lastEditedAt"> | null {
  if (!body.startsWith("## review-gate:")) return null;

  const verdictMatch = body.match(/^## review-gate:\s*(\S+)/);
  if (!verdictMatch) return null;

  const verdict = verdictMatch[1] as Verdict;
  if (!VALID_VERDICTS.has(verdict)) return null;

  const headShaMatch = body.match(/^head-sha:\s*([0-9a-f]{40})\s*$/m);
  if (!headShaMatch) return null;

  const reviewRound = parseIntegerField(body, "review-round");
  if (reviewRound === null) return null;

  const reviewedFiles = parseIntegerField(body, "reviewed-files");
  if (reviewedFiles === null) return null;

  const blockingSetMatches = [...body.matchAll(/^blocking-set:[ \t]*(.*?)\s*$/gm)];
  if (blockingSetMatches.length > 1) return null;
  if (blockingSetMatches.length === 0) {
    if (!commentedAt || !Number.isFinite(Date.parse(commentedAt)) || Date.parse(commentedAt) >= Date.parse(BLOCKING_SET_REQUIRED_SINCE)) return null;
  } else {
    const blockingSet = blockingSetMatches[0][1].trim();
    const blockingTargets = blockingSet === "" ? [] : blockingSet.split(",").map((target) => target.trim());
    if (blockingTargets.some((target) => target.length === 0)) return null;
    if (verdict === "needs-fix" && blockingTargets.length === 0) return null;
    if ((verdict === "merge-candidate" || verdict === "needs-human") && blockingTargets.length > 0) return null;
  }

  const rebaselineMatches = [...body.matchAll(/^rebaseline:[ \t]*(.*?)\s*$/gm)];
  if (rebaselineMatches.length > 1 || (rebaselineMatches.length === 1 &&
    (rebaselineMatches[0][1] !== "yes" || reviewRound !== 0))) return null;
  const rebaselineReasonMatches = [...body.matchAll(/^rebaseline-reason:[ \t]*(.*?)\s*$/gm)];
  if (rebaselineReasonMatches.length > 1) return null;
  const rebaselineReason = rebaselineReasonMatches[0]?.[1].trim();
  if (rebaselineReason !== undefined && (!rebaselineMatches.length || !rebaselineReason || rebaselineReason.length > 500)) return null;

  const nextActionMatches = [...body.matchAll(/^next-action:[ \t]*(.*?)\s*$/gm)];
  if (nextActionMatches.length > 1) return null;
  if (nextActionMatches.length === 0) {
    if (!commentedAt || !Number.isFinite(Date.parse(commentedAt)) || Date.parse(commentedAt) >= Date.parse(NEXT_ACTION_REQUIRED_SINCE)) return null;
  } else if (!validNextAction(verdict, nextActionMatches[0][1].trim(), headShaMatch[1], options.pullRequestNumber)) {
    return null;
  }

  const nextAction = nextActionMatches[0]?.[1].trim();
  return { verdict, headSha: headShaMatch[1], reviewRound, reviewedFiles, ...(nextAction === undefined ? {} : { nextAction }), ...(rebaselineReason === undefined ? {} : { rebaselineReason }) };
}

function parseGateReviewMetadata(body: string): { blockingTargets: string[] | null; blockingFindings: ReviewFinding[]; blockingFindingsComplete: boolean; rebaseline: boolean; rebaselineReason?: string } | null {
  const blockingSetMatches = [...body.matchAll(/^blocking-set:[ \t]*(.*?)\s*$/gm)];
  const rebaselineMatches = [...body.matchAll(/^rebaseline:[ \t]*(.*?)\s*$/gm)];
  const rebaselineReasonMatches = [...body.matchAll(/^rebaseline-reason:[ \t]*(.*?)\s*$/gm)];
  const reviewRound = body.match(/^review-round:[ \t]*(\d+)\s*$/m)?.[1];
  const rebaselineReason = rebaselineReasonMatches[0]?.[1].trim();
  if (blockingSetMatches.length > 1 || rebaselineMatches.length > 1 || rebaselineReasonMatches.length > 1 ||
    (rebaselineMatches.length === 1 && (rebaselineMatches[0][1] !== "yes" || reviewRound !== "0")) ||
    (rebaselineReasonMatches.length === 1 && (!rebaselineMatches.length || !rebaselineReason || rebaselineReason.length > 500))) return null;
  const blockingSet = blockingSetMatches[0]?.[1].trim();
  const blockingTargets = blockingSet === undefined ? null : blockingSet === "" ? [] : blockingSet.split(",").map((target) => target.trim());
  const parsedFindings = parseBlockingFindings(body, blockingTargets);
  return {
    blockingTargets,
    blockingFindings: parsedFindings.findings,
    blockingFindingsComplete: parsedFindings.complete,
    rebaseline: rebaselineMatches.length === 1,
    ...(rebaselineReason === undefined ? {} : { rebaselineReason }),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function targetNamedInLocation(location: string, target: string): boolean {
  const normalized = location.replace(/`/g, "");
  if (target === "PR body") {
    return /(?:^|[^A-Za-z0-9_./-])PR body(?=$|[^A-Za-z0-9_./-])/.test(normalized);
  }
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_./-])${escapeRegExp(target)}(?=$|[^A-Za-z0-9_./-])`);
  return pattern.test(normalized);
}

function parseGateFindingRow(rawLine: string): GateFindingRow | null {
  const line = rawLine.trim();
  const match = line.match(/^[-*] (?:\*\*)?\[([^\]]+)\] \[([^\]]+)\] (.+?)(?:\*\*)?\s+—\s+(.+?)\s*$/);
  if (!match) return null;
  const severity = match[1].trim();
  const disposition = match[2].trim();
  const location = match[3].trim();
  const finding = match[4].trim();
  if (!severity || !disposition || !location || !finding) return null;
  return { severity, disposition, location, finding };
}

function parseBlockingFindings(body: string, blockingTargets: string[] | null): { findings: ReviewFinding[]; complete: boolean } {
  const standardsHeadings = [...body.matchAll(/^### (?:Standards|Spec)\s*$/gm)].map((match) => match.index ?? -1);
  const laterHeadings = [...body.matchAll(/^### /gm)].map((match) => match.index ?? -1);
  const findings: ReviewFinding[] = [];
  let fixNowRowCount = 0;
  let parsedFixNowRowCount = 0;
  let unmatchedFixNowRowCount = 0;
  for (const headingIndex of standardsHeadings) {
    const nextHeading = laterHeadings.find((index) => index > headingIndex) ?? body.length;
    const section = body.slice(headingIndex, nextHeading);
    for (const rawLine of section.split("\n")) {
      const line = rawLine.trim();
      if (/^[-*].*\[fix-now\].*$/.test(line)) fixNowRowCount += 1;
      const row = parseGateFindingRow(line);
      if (!row || row.disposition !== "fix-now") continue;
      parsedFixNowRowCount += 1;
      const targets = blockingTargets ? blockingTargets.filter((target) => targetNamedInLocation(row.location, target)) : [];
      if (targets.length === 0) unmatchedFixNowRowCount += 1;
      if (targets.length > 0) findings.push({ targets, severity: row.severity, finding: row.finding });
    }
  }
  const complete = blockingTargets !== null && fixNowRowCount === parsedFixNowRowCount && unmatchedFixNowRowCount === 0 &&
    blockingTargets.every((target) => findings.some((finding) => finding.targets.includes(target)));
  return { findings, complete };
}

function compareCommentIdentity(left: Comment, right: Comment): number {
  const idOrder = typeof left.id === "number" && typeof right.id === "number"
    ? left.id - right.id
    : String(left.id ?? "").localeCompare(String(right.id ?? ""));
  return idOrder ||
    (left.url ?? "").localeCompare(right.url ?? "") ||
    left.body.localeCompare(right.body) ||
    (left.author?.login ?? "").toLowerCase().localeCompare((right.author?.login ?? "").toLowerCase()) ||
    (left.updatedAt ?? "").localeCompare(right.updatedAt ?? "");
}

function compareComments(left: Comment, right: Comment): number {
  return left.createdAt.localeCompare(right.createdAt) || compareCommentIdentity(left, right);
}

function orderedTrustedComments<Source extends Comment>(comments: Source[], options: ParseGateOptions, onUntrustedComment?: (login: string) => void): Source[] {
  return trustedComments(comments, options, onUntrustedComment).sort(compareComments);
}

function selectedMarkedComment<Source extends Comment>(comments: Source[], options: ParseGateOptions, onUntrustedComment?: (login: string) => void): { comments: Source[]; index: number } | null {
  const ordered = orderedTrustedComments(comments, options, onUntrustedComment);
  return ordered.length === 0 ? null : { comments: ordered, index: ordered.length - 1 };
}

function derivedReviewRound(comments: Comment[], selectedIndex: number, options: ParseGateOptions): number {
  let round = 0;
  let hasBaseline = false;
  for (let index = 0; index <= selectedIndex; index += 1) {
    const comment = comments[index];
    if (!parseGateBody(comment.body, comment.createdAt, options)) continue;
    if (/^rebaseline:[ \t]*yes\s*$/m.test(comment.body)) {
      round = 0;
      hasBaseline = true;
    } else {
      round += hasBaseline ? 1 : 0;
      hasBaseline = true;
    }
  }
  return round;
}

function selectedVerdict<Source extends Comment>(source: Source, parsed: Omit<GateComment, "commentedAt" | "commentId" | "commentUrl" | "lastEditedAt">, comments: Source[], selectedIndex: number, options: ParseGateOptions): GateComment {
  return {
    ...parsed,
    reviewRound: derivedReviewRound(comments, selectedIndex, options),
    commentedAt: source.createdAt,
    commentId: source.id ?? null,
    commentUrl: source.url ?? null,
    lastEditedAt: source.updatedAt ?? source.createdAt,
  };
}

function selectConformingVerdict<Source extends Comment>(comments: Source[], options: ParseGateOptions): { verdict: GateComment; source: Source } | null {
  const selected = selectedMarkedComment(comments, options);
  if (!selected) return null;
  const source = selected.comments[selected.index];
  const parsed = parseGateBody(source.body, source.createdAt, options);
  if (!parsed) return null;
  return { verdict: selectedVerdict(source, parsed, selected.comments, selected.index, options), source };
}

function parseGateComment(comments: Comment[], options: ParseGateOptions = {}, onUntrustedComment?: (login: string) => void): ParseGateCommentResult {
  const selected = selectedMarkedComment(comments, options, onUntrustedComment);
  if (!selected) return { kind: "none" };
  const selectedSource = selected.comments[selected.index];
  const parsed = parseGateBody(selectedSource.body, selectedSource.createdAt, options);
  if (!parsed) return { kind: "invalid", comment: selectedSource };
  return {
    kind: "parsed",
    verdict: selectedVerdict(selectedSource, parsed, selected.comments, selected.index, options),
  };
}

function latestConformingGateVerdict<Source extends Comment>(comments: Source[], options: ParseGateOptions = {}) {
  return selectConformingVerdict(comments, options);
}

function latestConformingGateComment(comments: Comment[], options: ParseGateOptions = {}): GateComment | null {
  return latestConformingGateVerdict(comments, options)?.verdict ?? null;
}

export type { Verdict, GateComment, Comment, ParseGateOptions, ReviewFinding };
export { latestConformingGateComment, latestConformingGateVerdict, parseGateBody, parseGateComment, parseGateFindingRow, parseGateReviewMetadata, reviewerLogins, targetNamedInLocation };
