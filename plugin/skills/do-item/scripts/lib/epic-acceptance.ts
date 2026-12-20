/**
 * The deterministic half of an epic acceptance review: one fresh snapshot of
 * an epic (its children, census, watermark, description hash, integration
 * commit, status-page entries and operator checks), the verdict comment that
 * records a review of it, and the binding a person's closure confirmation
 * names. `/jig:accept-epic` posts verdicts from it; `epic-sweep.ts
 * --close-accepted` and `--settle-followups` re-read it before acting on one.
 */
import { createHash } from "node:crypto";
import {
  childWatermark,
  type EpicAcceptanceMetaPayload,
  type EpicAcceptanceReading,
  type EpicVerdict,
  encodeEpicAcceptanceMeta,
  epicDescHash,
  newestEpicAcceptance,
  type WatermarkChildInput,
} from "../../../../shared/epic-closure.ts";
import type { Writer } from "../../../../shared/records/writer-shape.ts";
import {
  epicChildDisposition,
  type ReconcileVocabulary,
} from "../reconcile_parent_status.ts";
import {
  EpicSweepError,
  operatorSteps,
  owesOperatorCheck,
  type ReadEntry,
  type ScopeAssessment,
  type StatusEntry,
} from "./epic-sweep-plan.ts";
import type {
  CommentFact,
  Issue,
  IssueRelation,
  IssueSummary,
  Tracker,
} from "./tracker/port.ts";

export const PLAN_PATH = "design/plan.md";
export const ROADMAP_PATH = "ROADMAP.md";

/** Where the snapshot's status-page entries came from. */
export type StatusSource = "derived" | "scope" | "none" | "ambiguous";

interface DerivedItem {
  /** The one plan item the epic names, or null. */
  item: number | null;
  /** The epic mentions a status page or a plan item without naming exactly one. */
  ambiguous: boolean;
}

const TITLE_ITEM =
  /^\s*(?:(?:plan|roadmap)\s+)?item\s+([1-9]\d*)\s*(?::|\.(?:\s|$)|\s[-–—]\s)/i;
const STATUS_MENTION =
  /(?:\b(?:plan|roadmap)\.md\b|\b(?:plan|roadmap)\s+item\s+[1-9]\d*\b)/i;

/**
 * The plan item an epic names as its own: only a title opening with
 * `Item <N>:` (or `Plan item <N>:`) names it. A link to `plan.md#<N>-…` or
 * prose such as "gated on plan item 40" may name a dependency rather than
 * the epic's own entry, so without such a title any mention of a status page
 * is ambiguous, and a scope input names the entries.
 */
export function deriveStatusItem(epic: {
  title: string;
  description: string;
}): DerivedItem {
  const titled = TITLE_ITEM.exec(epic.title)?.[1];
  if (titled !== undefined) return { item: Number(titled), ambiguous: false };
  return {
    item: null,
    ambiguous: STATUS_MENTION.test(`${epic.title}\n${epic.description}`),
  };
}

function leadingItem(heading: string): number | null {
  const match = /^\s*([1-9]\d*)\./.exec(heading);
  return match ? Number(match[1]) : null;
}

/** The derived entry, checked against the scope input's entry for the same page. */
function agreedEntry(
  derived: StatusEntry | null,
  given: StatusEntry | null,
  page: string,
): StatusEntry | null {
  if (derived === null) return given;
  if (
    given !== null &&
    (given.path !== derived.path ||
      leadingItem(given.heading) !== leadingItem(derived.heading))
  )
    throw new EpicSweepError(
      `the scope input's ${page} entry (${given.path} "${given.heading}") disagrees with the epic's own item (${derived.path} "${derived.heading}")`,
    );
  return derived;
}

export interface StatusPlan {
  source: StatusSource;
  plan: StatusEntry | null;
  roadmap: StatusEntry | null;
}

/** The status-page entries the epic owes, derived first and the scope input second. */
export function statusPlan(
  epic: { title: string; description: string },
  scope: Pick<ScopeAssessment, "plan" | "roadmap"> | undefined,
): StatusPlan {
  const derived = deriveStatusItem(epic);
  const givenPlan = scope?.plan ?? null;
  const givenRoadmap = scope?.roadmap ?? null;
  if (derived.item !== null) {
    const heading = `${derived.item}.`;
    return {
      source: "derived",
      plan: agreedEntry({ path: PLAN_PATH, heading }, givenPlan, "plan"),
      roadmap: agreedEntry(
        { path: ROADMAP_PATH, heading },
        givenRoadmap,
        "roadmap",
      ),
    };
  }
  if (givenPlan !== null || givenRoadmap !== null)
    return { source: "scope", plan: givenPlan, roadmap: givenRoadmap };
  return {
    source: derived.ambiguous ? "ambiguous" : "none",
    plan: null,
    roadmap: null,
  };
}

export interface AcceptanceChild {
  key: string;
  title: string;
  stateType: string;
  stateName: string;
  disposition: WatermarkChildInput["disposition"];
  terminalAt: string | null;
}

export interface CheckedEntry extends StatusEntry {
  present: boolean;
}

export interface SnapshotComment {
  url: string | null;
  createdAt: string;
  editedAt: string | null;
  author: string | null;
  trusted: boolean;
  body: string;
}

export type AcceptanceSummary =
  | { status: "none" }
  | { status: "invalid"; reason: string; url: string | null }
  | {
      status: "valid";
      verdict: EpicVerdict;
      url: string | null;
      at: string;
      current: boolean;
    };

export interface AcceptanceSnapshot {
  schema: "epic-acceptance-snapshot/v1";
  epic: {
    key: string;
    title: string;
    url: string | null;
    stateType: string;
    stateName: string;
    labels: string[];
    description: string;
  };
  epicDescHash: string;
  childWatermark: string;
  baseHead: string;
  children: EpicAcceptanceMetaPayload["children"];
  childDetail: AcceptanceChild[];
  statusSource: StatusSource;
  statusEntries: { plan: CheckedEntry | null; roadmap: CheckedEntry | null };
  manualOps: boolean;
  manualOpsLabel: boolean;
  operatorChecklist: "none" | "parsed" | "unparsed";
  operatorSteps: string[];
  relations: IssueRelation[];
  comments: SnapshotComment[];
  acceptance: AcceptanceSummary;
}

/** One fresh read: the snapshot and the raw tracker facts the closure modes act on. */
export interface AcceptanceRead {
  snapshot: AcceptanceSnapshot;
  epic: Issue;
  comments: CommentFact[];
  reading: EpicAcceptanceReading;
}

type EpicWatermarkTracker = Pick<
  Tracker,
  "getIssue" | "listChildren" | "issuesByKeys" | "terminalTimestamps"
>;

export type AcceptanceTracker = EpicWatermarkTracker &
  Pick<Tracker, "listRelations" | "issueComments">;

/** Fetch the integration branch and read the named entries at its head. */
export type IntegrationReader = (
  entries: readonly StatusEntry[],
) => Promise<{ commit: string; readEntry: ReadEntry }>;

export interface SnapshotOptions {
  vocabulary: ReconcileVocabulary;
  scope?: ScopeAssessment | undefined;
  integration: IntegrationReader;
}

/** Every child, read twice and through the batch read, so a partial list is refused. */
async function readChildren(
  tracker: EpicWatermarkTracker,
  epic: Issue,
  signal?: AbortSignal,
): Promise<
  { child: IssueSummary; labels: string[]; terminalAt: string | null }[]
> {
  const listed = await tracker.listChildren(epic.identifier, signal);
  const keys = epic.children
    .map((child) => child.identifier)
    .sort((a, b) => a.localeCompare(b));
  const listedKeys = listed
    .map((child) => child.identifier)
    .sort((a, b) => a.localeCompare(b));
  if (JSON.stringify(keys) !== JSON.stringify(listedKeys))
    throw new EpicSweepError(
      `${epic.identifier}'s child list was truncated or changed during the read (${keys.length} on the epic, ${listedKeys.length} listed)`,
    );
  if (keys.length === 0) return [];
  const facts = await tracker.issuesByKeys(keys, signal);
  return epic.children.map((child) => {
    const fact = facts.get(child.identifier);
    if (fact === undefined)
      throw new EpicSweepError(
        `child ${child.identifier} of ${epic.identifier} could not be read`,
      );
    if (fact.stateType !== child.state.type)
      throw new EpicSweepError(
        `child ${child.identifier} changed state during the read; read again`,
      );
    return {
      child,
      labels: child.labels ?? fact.labels,
      terminalAt: fact.terminalAt ?? null,
    };
  });
}

function censusOf(children: readonly AcceptanceChild[]) {
  const keysOf = (dispositions: readonly string[]) =>
    children
      .filter((child) => dispositions.includes(child.disposition))
      .map((child) => child.key);
  return {
    completed: keysOf(["completed"]),
    abandoned: keysOf(["abandoned"]),
    open: keysOf(["incomplete"]),
    personTails: keysOf(["person-check"]),
    ordinaryTails: keysOf(["extractable-tail"]),
  };
}

function snapshotComment(comment: CommentFact): SnapshotComment {
  return {
    url: comment.url ?? null,
    createdAt: comment.createdAt,
    editedAt: comment.editedAt ?? null,
    author: comment.author?.name ?? null,
    trusted: comment.trusted,
    body: comment.body,
  };
}

function summarize(
  reading: EpicAcceptanceReading,
  watermark: string,
  descHash: string,
): AcceptanceSummary {
  if (reading.status === "none") return { status: "none" };
  if (reading.status === "invalid")
    return {
      status: "invalid",
      reason: reading.reason,
      url: reading.comment.url ?? null,
    };
  return {
    status: "valid",
    verdict: reading.verdict,
    url: reading.comment.url ?? null,
    at: reading.effectiveAt,
    current:
      reading.meta.childWatermark === watermark &&
      reading.meta.epicDescHash === descHash,
  };
}

async function checkEntries(
  plan: StatusPlan,
  integration: IntegrationReader,
): Promise<{
  commit: string;
  plan: CheckedEntry | null;
  roadmap: CheckedEntry | null;
}> {
  const entries = [plan.plan, plan.roadmap].filter(
    (entry): entry is StatusEntry => entry !== null,
  );
  const { commit, readEntry } = await integration(entries);
  const check = async (entry: StatusEntry | null) =>
    entry === null ? null : { ...entry, present: await readEntry(entry) };
  return {
    commit,
    plan: await check(plan.plan),
    roadmap: await check(plan.roadmap),
  };
}

/** Read the epic and its complete child list before binding an acceptance record. */
export async function readEpicWatermark(
  tracker: EpicWatermarkTracker,
  key: string,
  vocabulary: ReconcileVocabulary,
  signal?: AbortSignal,
): Promise<{
  epic: Issue;
  childDetail: AcceptanceChild[];
  childWatermark: string;
  epicDescHash: string;
}> {
  const epic = await tracker.getIssue(key, signal);
  if (epic === null || !epic.isEpic)
    throw new EpicSweepError(`${key} is not a readable epic`);
  const read = await readChildren(tracker, epic, signal);
  const childDetail: AcceptanceChild[] = read.map(
    ({ child, labels, terminalAt }) => ({
      key: child.identifier,
      title: child.title,
      stateType: child.state.type,
      stateName: child.state.name,
      disposition: epicChildDisposition({ ...child, labels }, vocabulary),
      terminalAt,
    }),
  );
  const watermark = childWatermark(childDetail, {
    terminalTimestampsAvailable: tracker.terminalTimestamps === true,
  });
  if (!watermark.ok) throw new EpicSweepError(watermark.failure.reason);
  return {
    epic,
    childDetail,
    childWatermark: watermark.value,
    epicDescHash: epicDescHash(epic.description),
  };
}

/** Read the epic fresh and compute every deterministic fact an acceptance verdict binds. */
export async function readAcceptance(
  tracker: AcceptanceTracker,
  key: string,
  options: SnapshotOptions,
): Promise<AcceptanceRead> {
  const {
    epic,
    childDetail,
    childWatermark: watermark,
    epicDescHash: descHash,
  } = await readEpicWatermark(tracker, key, options.vocabulary);
  const status = statusPlan(epic, options.scope);
  const checked = await checkEntries(status, options.integration);
  const steps = operatorSteps(epic, options.vocabulary);
  const owed = owesOperatorCheck(epic, options.vocabulary);
  const relations = await tracker.listRelations(epic.identifier);
  const { comments } = await tracker.issueComments(epic.identifier);
  const reading = newestEpicAcceptance(comments, epic.identifier);
  const snapshot: AcceptanceSnapshot = {
    schema: "epic-acceptance-snapshot/v1",
    epic: {
      key: epic.identifier,
      title: epic.title,
      url: epic.url,
      stateType: epic.state.type,
      stateName: epic.state.name,
      labels: epic.labels,
      description: epic.description,
    },
    epicDescHash: descHash,
    childWatermark: watermark,
    baseHead: checked.commit,
    children: censusOf(childDetail),
    childDetail,
    statusSource: status.source,
    statusEntries: { plan: checked.plan, roadmap: checked.roadmap },
    manualOps: owed,
    manualOpsLabel: epic.labels.includes(options.vocabulary.labels.manualOps),
    operatorChecklist: !owed ? "none" : steps === null ? "unparsed" : "parsed",
    operatorSteps: steps ?? [],
    relations,
    comments: comments.map(snapshotComment),
    acceptance: summarize(reading, watermark, descHash),
  };
  return { snapshot, epic, comments, reading };
}

// ── The verdict comment ──────────────────────────────────────────────────

const RESERVED_MARKERS = [
  "epic-acceptance-verdict",
  "jig-epic-acceptance",
  "jig:epic-waiver",
  "jig:epic-sweep",
  "jig-epic-accept-claim",
  "jig-epic-accept-request",
];

const leftovers = (snapshot: AcceptanceSnapshot) =>
  [snapshot.statusEntries.plan, snapshot.statusEntries.roadmap].filter(
    (entry) => entry?.present === true,
  ) as CheckedEntry[];

/**
 * Why the deterministic facts contradict the verdict, or an empty list. A
 * clean `ACCEPT` needs finished children with no tail, no status-page
 * leftover, a derivable status page and no operator check; an
 * `ACCEPT-WITH-FOLLOWUPS` needs no ordinary child left open. `REJECT` is
 * always consistent.
 */
export function verdictConflicts(
  snapshot: AcceptanceSnapshot,
  verdict: EpicVerdict,
): string[] {
  if (verdict === "REJECT") return [];
  const conflicts: string[] = [];
  const { children } = snapshot;
  if (children.open.length > 0)
    conflicts.push(
      `ordinary children are still open (${children.open.join(", ")}): finish or abandon them, or record REJECT`,
    );
  if (verdict === "ACCEPT-WITH-FOLLOWUPS") return conflicts;
  if (snapshot.childDetail.length === 0)
    conflicts.push("the epic has no children to accept");
  const tails = [...children.personTails, ...children.ordinaryTails];
  if (tails.length > 0)
    conflicts.push(
      `extractable tails remain (${tails.join(", ")}): record ACCEPT-WITH-FOLLOWUPS`,
    );
  for (const entry of leftovers(snapshot))
    conflicts.push(
      `${entry.path} still carries "${entry.heading}" on the integration branch: record ACCEPT-WITH-FOLLOWUPS`,
    );
  if (snapshot.statusSource === "ambiguous")
    conflicts.push(
      "the epic mentions a status page without naming exactly one item: name its plan and roadmap entries in a scope input",
    );
  if (snapshot.manualOps)
    conflicts.push(
      "the epic still owes an operator check (manual-ops label or person-check state): record ACCEPT-WITH-FOLLOWUPS",
    );
  return conflicts;
}

/** The report a session wrote, refused when empty or carrying a reserved marker. */
export function checkedReport(report: string): string {
  const text = report.replace(/\r\n?/g, "\n").trim();
  if (text === "") throw new EpicSweepError("the acceptance report is empty");
  const reserved = RESERVED_MARKERS.find((marker) => text.includes(marker));
  if (reserved !== undefined)
    throw new EpicSweepError(
      `the acceptance report must not carry the reserved marker "${reserved}"`,
    );
  return text;
}

/** The metadata the verdict comment carries, from the snapshot it records. */
export function acceptanceMeta(
  snapshot: AcceptanceSnapshot,
  verdict: EpicVerdict,
): EpicAcceptanceMetaPayload {
  return {
    verdict,
    epicDescHash: snapshot.epicDescHash,
    baseHead: snapshot.baseHead,
    childWatermark: snapshot.childWatermark,
    children: snapshot.children,
    statusEntries: {
      plan: snapshot.statusEntries.plan,
      roadmap: snapshot.statusEntries.roadmap,
    },
    manualOps: snapshot.manualOps,
  };
}

/**
 * The verdict comment: the report, then the `epic-acceptance-meta` envelope,
 * then the verdict marker on the exact last line.
 */
export function formatVerdictComment(
  snapshot: AcceptanceSnapshot,
  verdict: EpicVerdict,
  report: string,
  writer: Writer,
  at: string,
): string {
  const meta = encodeEpicAcceptanceMeta(
    { key: snapshot.epic.key, writer, at },
    acceptanceMeta(snapshot, verdict),
  );
  return `${checkedReport(report)}\n\n${meta}\n<!-- epic-acceptance-verdict: ${verdict} -->`;
}

/** The facts a reviewed snapshot and a fresh one must share for a verdict to record the review. */
export function staleSince(
  reviewed: Pick<
    AcceptanceSnapshot,
    "epicDescHash" | "childWatermark" | "statusEntries"
  >,
  fresh: AcceptanceSnapshot,
): string[] {
  const stale: string[] = [];
  if (reviewed.epicDescHash !== fresh.epicDescHash)
    stale.push("the epic's description changed");
  if (reviewed.childWatermark !== fresh.childWatermark)
    stale.push("the epic's children changed");
  const presence = (entries: AcceptanceSnapshot["statusEntries"]) =>
    JSON.stringify([entries.plan, entries.roadmap]);
  if (presence(reviewed.statusEntries) !== presence(fresh.statusEntries))
    stale.push("the status-page entries changed on the integration branch");
  return stale;
}

// ── The closure binding ──────────────────────────────────────────────────

export type ClosureMode = "close-accepted" | "settle-followups";

export interface ClosureBinding {
  mode: ClosureMode;
  epic: string;
  verdictUrl: string;
  scopeDigest: string;
  personTails: string[];
  ordinaryTails: string[];
  operatorSteps: string[];
}

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The digest of one epic's scope input, as `readScopes` normalized it. */
export function scopeDigest(scope: ScopeAssessment): string {
  return sha256(
    JSON.stringify({
      epic: scope.epic,
      plan: scope.plan,
      roadmap: scope.roadmap,
      remainder: scope.remainder,
    }),
  );
}

/** The digest of everything a confirmation authorizes. */
export function bindingDigest(binding: ClosureBinding): string {
  return sha256(
    JSON.stringify({
      mode: binding.mode,
      epic: binding.epic,
      verdictUrl: binding.verdictUrl,
      scopeDigest: binding.scopeDigest,
      personTails: binding.personTails,
      ordinaryTails: binding.ordinaryTails,
      operatorSteps: binding.operatorSteps,
    }),
  );
}

/**
 * The epic key as the tracker writes it, refused when it is no key of the
 * configured tracker.
 */
export function epicKeyOf(
  keys: { normalize(input: string): string | null } | null,
  raw: string,
): string {
  const key = keys?.normalize(raw) ?? null;
  if (key === null)
    throw new EpicSweepError(`${raw} is not an issue key of this tracker`);
  return key;
}

/** The line a person posts on the epic to confirm exactly this binding. */
export function confirmationLine(binding: ClosureBinding): string {
  return `Confirm ${binding.mode} ${binding.epic} ${bindingDigest(binding)}`;
}
