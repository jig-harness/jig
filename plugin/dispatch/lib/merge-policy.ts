/** The dispatcher admits one merge from facts bound to a certified head. */
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { parseMs } from "../../shared/time.ts";
import type { ForgeFacts } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import {
  type AutomationFacts,
  trustedEntryFor,
  trustedLogin,
  trustVerdict,
} from "../../skills/drive-pr/scripts/lib/trusted-automation.ts";
import { mergeChecks } from "./merge-policy-checks.ts";
import {
  MERGE_SIZES,
  type MergeClass,
  type MergeMethod,
  type MergePolicy as BaseMergePolicy,
  parseMergePolicy as parseBaseMergePolicy,
} from "./merge-policy-config.ts";
import {
  explicitWorkflow,
  filePaths,
  matchedPath,
  protectedPath,
  readableFiles,
  workflowPath,
} from "./merge-policy-paths.ts";

export type { MergeIdentity, MergeMethod } from "./merge-policy-config.ts";

export interface MergePolicy extends BaseMergePolicy {
  /** The repository's human-in-the-loop label, including its configured spelling. */
  hitlLabel: string;
}

/** Read the merge rules and the repository's independent human-decision veto. */
export function parseMergePolicy(
  values: Record<string, unknown>,
): Outcome<MergePolicy | null, "invalid-merge-policy"> {
  const parsed = parseBaseMergePolicy(values);
  if (!parsed.ok) return parsed;
  if (parsed.value === null) return ok(null);
  const labels = attempt(
    "invalid-merge-policy",
    "the repository's tracker labels are invalid",
    () => parseTrackerLabels(values),
  );
  if (!labels.ok) return labels;
  return ok({ ...parsed.value, hitlLabel: labels.value.hitl });
}

/** Pull request facts re-read for delegation. `base` here is the branch name. */
export type MergePolicyFacts = Pick<
  ForgeFacts,
  | "head"
  | "base"
  | "draft"
  | "mergeable"
  | "mergeState"
  | "mergeQueue"
  | "reviewDecision"
  | "authorAssociation"
  | "author"
  | "crossRepository"
  | "labels"
  | "labelsPartial"
  | "unresolvedThreads"
  | "checks"
  | "methods"
  | "partial"
>;

export interface MergeFile {
  path: string;
  previousPath?: string;
  status: string;
}

export interface MergeCertificate {
  head: string;
  at: string;
}

export interface MergePolicyInput {
  facts: MergePolicyFacts;
  defaultBranch: string;
  certificate: MergeCertificate | null;
  listedHead: string;
  killed: boolean;
  holdLabels: readonly string[];
  /** `null` means the complete forge reading shows no linked issue. */
  tracker:
    | { labels: readonly string[]; size: string | null }
    | "unreadable"
    | null;
  files: readonly MergeFile[] | null;
  changedLines: number | null;
  /** A verified regular file at both ends of a diff with an unchanged default-branch overlay. */
  overlay?: { before: string; after: string };
  commits: readonly string[] | null;
  automation?: Outcome<AutomationFacts, "unreadable">;
  /** Complete timeline evidence for draft-skipping reviewers; absent or null when not read. */
  reviewTimeline?: readonly unknown[] | null;
}

export interface MergeAdmission {
  className: string;
  head: string;
  method: MergeMethod;
  checks: readonly string[];
  certificate: MergeCertificate;
}

export type MergeRefusal =
  | "host-paused"
  | "uncertified-head"
  | "moved-head"
  | "forge-unreadable"
  | "fork"
  | "wrong-base"
  | "held"
  | "forge-blocked"
  | "tracker-unreadable"
  | "paths-unreadable"
  | "protected-path"
  | "no-class"
  | "commits-unreadable"
  | "automation-unreadable"
  | "excluded-label"
  | "excluded-path"
  | "size"
  | "merge-method"
  | "required-check"
  | "reviewer-check"
  | "draft-review";

type Decision<Value> = Outcome<Value, MergeRefusal>;

const HEAD_OID = /^[a-f0-9]{40}$/;
const MERGES_NOW = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const OWN_AUTHOR = new Set(["MEMBER", "OWNER", "COLLABORATOR"]);
const OWN = "own";
const TRUSTED_AUTOMATION = "trusted-automation";
const SUBJECT = /^([a-z]+)(?:\(([^()\s][^()\r\n]*)\))?!?: \S/;

/** Whether the forge permits a direct merge under its current rules. */
export function immediatelyMergeable(mergeState: string): boolean {
  return MERGES_NOW.has(mergeState);
}

function verifiedHead(input: MergePolicyInput): Decision<MergeCertificate> {
  if (input.killed)
    return failed("host-paused", "this host has paused delegated merges");
  const { facts, certificate, listedHead } = input;
  if (
    certificate === null ||
    !HEAD_OID.test(certificate.head) ||
    !Number.isFinite(parseMs(certificate.at))
  )
    return failed(
      "uncertified-head",
      "the drive has no readable convergence certificate",
    );
  if (certificate.head !== facts.head || certificate.head !== listedHead)
    return failed(
      "moved-head",
      "the pull request is no longer at the head certified by the drive",
    );
  return ok(certificate);
}

function forgeBlock(facts: MergePolicyFacts): string | null {
  if (facts.draft || facts.unresolvedThreads !== 0)
    return "the pull request is a draft or has unresolved review threads";
  if (facts.mergeQueue) return "the forge requires the merge queue";
  if (
    facts.mergeable !== "MERGEABLE" ||
    !immediatelyMergeable(facts.mergeState)
  )
    return `the forge does not allow an immediate merge (${facts.mergeState})`;
  if (facts.reviewDecision !== null && facts.reviewDecision !== "APPROVED")
    return "the forge reports that review is still required";
  return null;
}

function forgeReady(
  policy: MergePolicy,
  input: MergePolicyInput,
): Decision<string> {
  const { facts } = input;
  if (facts.partial !== null || facts.labelsPartial === true || !facts.author)
    return failed(
      "forge-unreadable",
      facts.partial ??
        "the pull request's author or labels did not read completely",
    );
  if (facts.crossRepository !== false)
    return failed(
      "fork",
      "the pull request head is not known to be in the target repository",
    );
  if (!input.defaultBranch || facts.base !== input.defaultBranch)
    return failed(
      "wrong-base",
      "the pull request does not target the forge's default branch",
    );
  const holds = new Set(input.holdLabels.map((label) => label.toLowerCase()));
  if (policy.ciHoldLabel !== null) holds.add(policy.ciHoldLabel.toLowerCase());
  const heldBy = facts.labels.find((label) => holds.has(label.toLowerCase()));
  if (heldBy !== undefined)
    return failed("held", `the pull request has the ${heldBy} hold label`);
  const block = forgeBlock(facts);
  return block === null
    ? ok(trustedLogin(facts.author))
    : failed("forge-blocked", block);
}

function automationVerdict(
  policy: MergePolicy,
  input: MergePolicyInput,
  files: readonly MergeFile[],
): Decision<boolean> {
  const entry = trustedEntryFor(input.facts.author, policy.trustedAutomation);
  if (entry === null) return ok(false);
  const { automation } = input;
  if (automation?.ok !== true)
    return failed(
      "automation-unreadable",
      automation?.failure.reason ??
        "the trusted bot's commits and files did not read",
    );
  // The trusted read and the pinned change must contain the same sides of every changed path.
  const pinned = new Set(
    files.map((file) => JSON.stringify([file.path, file.previousPath ?? null])),
  );
  const observed = new Set(
    automation.value.files.map((file) =>
      JSON.stringify([file.path, file.previous]),
    ),
  );
  if (
    automation.value.head !== input.facts.head ||
    pinned.size !== observed.size ||
    [...observed].some((file) => !pinned.has(file))
  )
    return failed(
      "automation-unreadable",
      "the trusted bot's evidence does not match the certified change",
    );
  return ok(trustVerdict({ ...input.facts, automation }, entry).met);
}

function authorsMatch(
  selected: MergeClass,
  input: MergePolicyInput,
  login: string,
  automated: Decision<boolean>,
): Decision<boolean> {
  const { authors } = selected;
  const named =
    login !== OWN && login !== TRUSTED_AUTOMATION && authors.includes(login);
  if (authors.length === 0 || named) return ok(true);
  if (
    authors.includes(OWN) &&
    !login.endsWith("[bot]") &&
    OWN_AUTHOR.has(input.facts.authorAssociation)
  )
    return ok(true);
  return authors.includes(TRUSTED_AUTOMATION) ? automated : ok(false);
}

function commitsMatch(subject: string, selectors: readonly string[]): boolean {
  const match = SUBJECT.exec(subject);
  if (match === null) return false;
  const [, type, scope] = match;
  return selectors.some(
    (selector) =>
      selector === type ||
      (scope !== undefined && selector === `${type}(${scope})`),
  );
}

function selectClass(
  policy: MergePolicy,
  input: MergePolicyInput,
  login: string,
  paths: readonly string[],
  automated: Decision<boolean>,
): Decision<MergeClass> {
  for (const candidate of policy.classes) {
    if (
      candidate.paths.length > 0 &&
      !paths.every((path) => matchedPath(path, candidate.paths))
    )
      continue;
    const author = authorsMatch(candidate, input, login, automated);
    if (!author.ok) return author;
    if (!author.value) continue;
    if (candidate.commits.length === 0) return ok(candidate);
    if (input.commits === null || input.commits.length === 0)
      return failed(
        "commits-unreadable",
        `the commit subjects needed to match class ${candidate.name} did not read`,
      );
    if (
      input.commits.every((subject) => commitsMatch(subject, candidate.commits))
    )
      return ok(candidate);
  }
  return failed(
    "no-class",
    "no delegated merge class selects this pull request",
  );
}

function allowedWorkflow(
  selected: MergeClass,
  login: string,
  path: string,
  automated: Decision<boolean>,
): boolean {
  return (
    automated.ok &&
    automated.value &&
    (selected.authors.includes(TRUSTED_AUTOMATION) ||
      selected.authors.includes(login)) &&
    explicitWorkflow(path, selected.paths)
  );
}

function sizeFits(selected: MergeClass, input: MergePolicyInput): boolean {
  const size = input.tracker === "unreadable" ? null : input.tracker?.size;
  if (size != null) {
    const knownSizes: readonly string[] = MERGE_SIZES;
    const rank = knownSizes.indexOf(size.trim().toLowerCase());
    return rank >= 0 && rank <= MERGE_SIZES.indexOf(selected.maxSize);
  }
  const { changedLines } = input;
  return (
    changedLines !== null &&
    Number.isSafeInteger(changedLines) &&
    changedLines >= 0 &&
    changedLines <= selected.maxChangedLines
  );
}

function excluded(
  policy: MergePolicy,
  selected: MergeClass,
  input: MergePolicyInput,
  paths: readonly string[],
): Decision<true> {
  const trackerLabels =
    input.tracker === "unreadable" ? [] : (input.tracker?.labels ?? []);
  const evidenceLabels = [...input.facts.labels, ...trackerLabels];
  const hitl = policy.hitlLabel.trim().toLowerCase();
  const humanDecision = evidenceLabels.find((label) => {
    const folded = label.trim().toLowerCase();
    return folded === hitl || folded.startsWith(`${hitl}:`);
  });
  if (humanDecision !== undefined)
    return failed(
      "excluded-label",
      `the ${humanDecision} label reserves this merge for a person`,
    );
  const labels = new Set(
    selected.refuseLabels.map((label) => label.toLowerCase()),
  );
  const label = evidenceLabels.find((label) => labels.has(label.toLowerCase()));
  if (label !== undefined)
    return failed(
      "excluded-label",
      `class ${selected.name} refuses the ${label} label`,
    );
  const path = paths.find((path) => matchedPath(path, selected.refusePaths));
  if (path !== undefined)
    return failed(
      "excluded-path",
      `class ${selected.name} refuses changes to ${path}`,
    );
  if (!sizeFits(selected, input))
    return failed(
      "size",
      `the change does not meet the size limit of class ${selected.name}`,
    );
  if (input.facts.methods[selected.method] !== true)
    return failed(
      "merge-method",
      `the repository does not allow the ${selected.method} merge method`,
    );
  return ok(true);
}

export function evaluateMergePolicy(
  policy: MergePolicy,
  input: MergePolicyInput,
): Outcome<MergeAdmission, MergeRefusal> {
  const certificate = verifiedHead(input);
  if (!certificate.ok) return certificate;
  const login = forgeReady(policy, input);
  if (!login.ok) return login;
  if (input.tracker === "unreadable")
    return failed(
      "tracker-unreadable",
      "the linked tracker item's labels or size did not read",
    );
  if (!readableFiles(input.files))
    return failed(
      "paths-unreadable",
      "the certified change's complete paths did not read",
    );
  const protectedFile = protectedPath(policy, input.files, input.overlay);
  if (protectedFile !== undefined)
    return failed(
      "protected-path",
      `delegated merge protects ${protectedFile}`,
    );

  const paths = input.files.flatMap(filePaths);
  const automated = automationVerdict(policy, input, input.files);
  const selection = selectClass(policy, input, login.value, paths, automated);
  if (!selection.ok) return selection;
  const selected = selection.value;
  const workflow = paths.find(
    (path) =>
      workflowPath(path) &&
      !allowedWorkflow(selected, login.value, path, automated),
  );
  if (workflow !== undefined)
    return failed(
      "protected-path",
      `delegated merge protects workflow ${workflow}`,
    );

  const eligibility = excluded(policy, selected, input, paths);
  if (!eligibility.ok) return eligibility;
  const checks = mergeChecks(
    policy,
    selected,
    input.facts.checks,
    input.facts.head,
    input.reviewTimeline,
  );
  if (!checks.ok) return checks;
  return ok({
    className: selected.name,
    head: certificate.value.head,
    method: selected.method,
    checks: checks.value,
    certificate: certificate.value,
  });
}
