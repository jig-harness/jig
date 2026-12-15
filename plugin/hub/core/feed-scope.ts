/**
 * What a viewer with a list grant receives of a granted repository's records
 * (design/dispatch-dashboard.md § A front on a private network).
 *
 * A grant of `all` is the fleet view: its records pass whole. A grant that
 * lists repositories gets their public facts, which are the ones already on
 * the forge or the tracker, and the line's own standing words (a stage, a
 * class, a time). Everything that says how a machine runs stays behind: an
 * account and its walls, a workspace, a terminal, a path, a process, a host's
 * slots, a receipt, and every sentence a tick or a run wrote for its owner,
 * since those name any of the above.
 *
 * Each record is rebuilt from a list of its public fields, so a field the
 * contract gains later is private until it is listed here. A required string
 * the viewer may not read becomes `WITHHELD`, so a reader of the contract
 * still reads the record. A reference to a repository outside the grant, in a
 * granted repository's record, is dropped with what it names.
 */
import type {
  LineAnsweredHold,
  LineCarried,
  LineDecision,
  LineLinks,
  LineMergeEvidence,
  LineNeed,
  LinePark,
  LineQueued,
  LineReady,
  LineRepo,
  LineSession,
  LineSettled,
  LineWork,
  NeedCause,
  OverlapReason,
  QuestionRecord,
} from "../../dispatch/lib/dashboard-contract.ts";
import {
  type FeedHostInfo,
  type FeedRecordEnvelope,
  type FeedThreadEntry,
  type HostRepoProjection,
  normalizeReportedLine,
  type ReportedRepoLine,
} from "./feed-fold.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import { asObject } from "./host-wire.ts";

/** What stands in a required text field the viewer may not read. */
const WITHHELD = "not shown to this viewer";

/** Whether `grant` is the fleet view, which reads every fact of every host. */
export function seesFleet(grant: ViewerGrant): boolean {
  return grant.repositories === "all";
}

/** Copies the named fields `value` holds. */
function pick<T extends object, const K extends readonly (keyof T)[]>(
  value: T,
  keys: K,
): Pick<T, K[number]> {
  const out: Partial<T> = {};
  for (const key of keys) if (value[key] !== undefined) out[key] = value[key];
  return out as Pick<T, K[number]>;
}

/** The objects of a reported list; a list that is none, or an entry that is not an object, brings nothing. */
function entries<T>(value: readonly T[] | undefined): T[] {
  return Array.isArray(value)
    ? value.filter((entry) => asObject(entry) !== null)
    : [];
}

/** A text kept only as whether there was one. */
const hidden = (text: string | null | undefined): string | null =>
  text == null ? null : WITHHELD;

const NAMED = "([\\w.-]+/[\\w.-]+)";
const REFERENCES: readonly RegExp[] = [
  // A station's address: `drive@owner/name#7`, `pickup@owner/name`.
  new RegExp(`^[a-z-]+@${NAMED}(?:#|$)`),
  // An item's or a pull request's key: `owner/name#7`.
  new RegExp(`^${NAMED}#\\d+$`),
  // A forge link.
  new RegExp(
    `^https?://[^/]+/${NAMED}/(?:pull|pulls|issues|commit|commits|blob|tree|compare|discussions|actions)(?:/|$)`,
  ),
];

/** The repository a link, an address or a key names; `null` when it names none. */
function repositoryNamed(reference: string): string | null {
  for (const shape of REFERENCES) {
    const found = shape.exec(reference)?.[1];
    if (found !== undefined) return found;
  }
  return null;
}

/** Whether the viewer may read what `references` name; one that names no repository is the record's own. */
function mayRead(
  grant: ViewerGrant,
  ...references: readonly (string | null | undefined)[]
): boolean {
  return references.every((reference) => {
    if (typeof reference !== "string") return true;
    const repository = repositoryNamed(reference);
    return repository === null || grantAllows(grant, repository);
  });
}

function scopeLinks(grant: ViewerGrant, links: LineLinks): LineLinks {
  return {
    items: entries(links.items)
      .filter((item) => mayRead(grant, item.key, item.url))
      .map((item) => pick(item, ["key", "url"])),
    prs: entries(links.prs)
      .filter((pr) => mayRead(grant, pr.url))
      .map((pr) => pick(pr, ["number", "url"])),
  };
}

const linksOf = (
  grant: ViewerGrant,
  row: { links?: LineLinks },
): { links?: LineLinks } =>
  row.links === undefined || asObject(row.links) === null
    ? {}
    : { links: scopeLinks(grant, row.links) };

/** The item a row names, unless it lives in a repository outside the grant. */
const itemOf = (
  grant: ViewerGrant,
  item: string | null | undefined,
): string | null => (item != null && mayRead(grant, item) ? item : null);

/**
 * Whether a row about one target may go out at all: a row about an item that
 * lives in a repository outside the grant carries that repository's title and
 * link, while a pull request's row is the granted repository's own.
 */
function rowVisible(
  grant: ViewerGrant,
  row: { pr?: number | null; target?: string | null; url?: string | null },
): boolean {
  return typeof row.pr === "number" || mayRead(grant, row.target, row.url);
}

function scopeQuestion(
  grant: ViewerGrant,
  record: QuestionRecord,
): QuestionRecord {
  const { sent, receipt } = record;
  return {
    ...pick(record, ["id", "version"]),
    receiver: mayRead(grant, record.receiver) ? record.receiver : null,
    evidence: entries(record.evidence)
      .filter((entry) => mayRead(grant, entry.label, entry.url))
      .map((entry) => pick(entry, ["kind", "label", "url"])),
    sent:
      sent == null
        ? null
        : pick(sent, ["actor", "authenticatedBy", "at", "option", "url"]),
    receipt:
      receipt == null
        ? null
        : {
            ...pick(receipt, ["outcome", "at"]),
            detail: hidden(receipt.detail),
          },
  };
}

/** The words of a decision a stage framed, which it also posted where the person answers. */
const DECISION_WORDS = [
  "decision",
  "question",
  "recommendation",
  "lines",
  "options",
  "steps",
] as const;

/**
 * A decision as the viewer reads it. The dispatcher's own cards name the
 * workspace, the checkout or the process they are about, so of those only the
 * standing goes out.
 */
function scopeDecision(
  grant: ViewerGrant,
  decision: LineDecision,
): LineDecision {
  const { answer, acted, questionRecord } = decision;
  const words =
    answer?.framedBy === "dispatcher"
      ? { lines: [], question: WITHHELD, recommendation: null }
      : pick(decision, DECISION_WORDS);
  return {
    ...pick(decision, [
      "digest",
      "parkedAt",
      "person",
      "key",
      "kind",
      "decisionClass",
      "answers",
      "answerState",
    ]),
    ...words,
    ...(answer === undefined || !mayRead(grant, answer.address)
      ? {}
      : { answer: pick(answer, ["station", "address", "on", "framedBy"]) }),
    ...(decision.unread === undefined ? {} : { unread: WITHHELD }),
    ...(acted == null
      ? {}
      : {
          acted: {
            ...pick(acted, ["answer", "option", "author", "outcome"]),
            detail: hidden(acted.detail),
          },
        }),
    ...(questionRecord === undefined || asObject(questionRecord) === null
      ? {}
      : { questionRecord: scopeQuestion(grant, questionRecord) }),
  };
}

/** What waits on the machine's owner rather than on anyone who reads the repository. */
const OWNER_CAUSES: ReadonlySet<NeedCause> = new Set([
  "tracker-unreachable",
  "account-sign-in",
  "account-credential-command",
  "account-startup",
  "account-credit",
  "low-quota",
  "calls-failing",
  "probe-floor",
  "state-storage",
  "dispatch-local-settings",
]);

/** Whether a need's question is one a drive or a session asked where the person answers, rather than words the dispatcher wrote for the host's owner. */
const askedInPublic = (need: LineNeed): boolean =>
  need.cause === "parked" ||
  entries(need.decisions).some((d) => d.answer?.framedBy === "session");

function scopeNeed(grant: ViewerGrant, need: LineNeed): LineNeed {
  return {
    ...pick(need, [
      "cause",
      "urgent",
      "act",
      "stage",
      "repo",
      "target",
      "pr",
      "title",
      "since",
    ]),
    ...(need.question === undefined
      ? {}
      : {
          question: askedInPublic(need) ? need.question : hidden(need.question),
        }),
    item: itemOf(grant, need.item),
    url: mayRead(grant, need.url) ? need.url : null,
    ...linksOf(grant, need),
    reason: WITHHELD,
    decisions: entries(need.decisions).map((d) => scopeDecision(grant, d)),
    notified: null,
    workspaces: [],
    ...(need.covers === undefined
      ? {}
      : { covers: need.covers.filter((key) => mayRead(grant, key)) }),
  };
}

const needVisible = (grant: ViewerGrant, need: LineNeed): boolean =>
  !OWNER_CAUSES.has(need.cause) && rowVisible(grant, need);

function scopeSession(grant: ViewerGrant, session: LineSession): LineSession {
  return {
    ...pick(session, [
      "record",
      "repo",
      "stage",
      "target",
      "pr",
      "title",
      "createdAt",
      "launch",
      "round",
      "samples",
      "heartbeat",
    ]),
    account: "",
    vendor: "",
    item: itemOf(grant, session.item),
    url: mayRead(grant, session.url) ? session.url : null,
    ...linksOf(grant, session),
    launchReason: hidden(session.launchReason),
    ...(session.stuck === undefined ? {} : { stuck: hidden(session.stuck) }),
    agent:
      session.agent == null ? null : pick(session.agent, ["state", "since"]),
    passTimeoutSec: null,
    workspace: null,
    replaces: null,
    episode: null,
    nudge: null,
    drifting: hidden(session.drifting),
    waiting: hidden(session.waiting),
  };
}

function scopeOverlap(
  grant: ViewerGrant,
  overlap: OverlapReason,
): OverlapReason {
  const on = entries(overlap.on)
    .filter((ref) => mayRead(grant, ref.ref, ref.url))
    .map((ref) => pick(ref, ["kind", "ref", "state", "url"]));
  return {
    ...pick(overlap, ["relation", "item"]),
    on,
    count: on.length,
    text: WITHHELD,
  };
}

function scopeQueued(grant: ViewerGrant, row: LineQueued): LineQueued {
  return {
    ...pick(row, [
      "source",
      "group",
      "stage",
      "repo",
      "target",
      "pr",
      "title",
      "stale",
      "assignedBy",
    ]),
    item: itemOf(grant, row.item),
    url: mayRead(grant, row.url) ? row.url : null,
    ...linksOf(grant, row),
    why: WITHHELD,
    hold: row.hold == null ? null : pick(row.hold, ["leader", "area", "since"]),
    ...(row.pickupHold === undefined
      ? {}
      : { pickupHold: pick(row.pickupHold, ["by", "at"]) }),
    launch:
      row.launch == null
        ? null
        : { outcome: row.launch.outcome, detail: WITHHELD },
    ...(row.overlap === undefined
      ? {}
      : { overlap: scopeOverlap(grant, row.overlap) }),
  };
}

function scopeMergeEvidence(
  grant: ViewerGrant,
  evidence: LineMergeEvidence,
): LineMergeEvidence {
  return {
    ...pick(evidence, [
      "priority",
      "highRiskLines",
      "changedLines",
      "changedFiles",
      "areas",
      "recheck",
      "base",
      "head",
      "readyAt",
      "gaps",
    ]),
    releases:
      evidence.releases == null
        ? null
        : entries(evidence.releases)
            .filter((release) => mayRead(grant, release.item, release.url))
            .map((release) => pick(release, ["item", "title", "url"])),
  };
}

function scopeReady(grant: ViewerGrant, card: LineReady): LineReady {
  return {
    ...pick(card, [
      "repo",
      "pr",
      "url",
      "title",
      "head",
      "place",
      "route",
      "held",
      "lane",
      "says",
      "act",
      "waitingFor",
      "command",
      "withheld",
      "requested",
      "failing",
      "failingOmitted",
      "conditions",
      "unblocks",
      "since",
    ]),
    ...linksOf(grant, card),
    ...(card.evidence === undefined || asObject(card.evidence) === null
      ? {}
      : { evidence: scopeMergeEvidence(grant, card.evidence) }),
  };
}

function scopeWork(grant: ViewerGrant, work: LineWork): LineWork {
  return {
    ...pick(work, [
      "repo",
      "pr",
      "observedAt",
      "priority",
      "head",
      "areas",
      "diff",
      "rounds",
      "roundsOmitted",
      "intervals",
      "intervalsOmitted",
      "gaps",
    ]),
    item: itemOf(grant, work.item),
  };
}

function scopeCarried(row: LineCarried): LineCarried {
  return {
    ...pick(row, ["repo", "target", "pr", "url", "drive"]),
    why: WITHHELD,
  };
}

const scopePark = (park: LinePark): LinePark =>
  pick(park, [
    "repo",
    "pr",
    "key",
    "kind",
    "digest",
    "parkedAt",
    "class",
    "answers",
  ]);

/** An entry of one answer: the targets it settled that the viewer may read; `null` when none is left. */
function scopeSettled(
  grant: ViewerGrant,
  entry: LineSettled,
): LineSettled | null {
  const targets = (entry.targets ?? []).filter((t) => mayRead(grant, t));
  if (
    targets.length === 0 ||
    !mayRead(grant, entry.url) ||
    (entry.cause !== null && OWNER_CAUSES.has(entry.cause))
  )
    return null;
  return {
    ...pick(entry, [
      "repo",
      "cause",
      "act",
      "title",
      "url",
      "at",
      "outcome",
      "by",
      "option",
      "recommended",
      "answer",
      "occurrence",
    ]),
    targets,
    // Only a drive's park is sure to have been asked on the pull request; the entry does not say who framed any other.
    question:
      entry.cause === "parked" ? entry.question : hidden(entry.question),
    // A steward's record is the host's own.
    who: entry.by === "steward" ? null : entry.who,
    via: mayRead(grant, entry.via) ? entry.via : null,
    how: WITHHELD,
    ...(entry.questions === undefined
      ? {}
      : {
          questions: entries(entry.questions).map((q) =>
            scopeQuestion(grant, q),
          ),
        }),
  };
}

function scopeAnsweredHold(
  grant: ViewerGrant,
  hold: LineAnsweredHold,
): LineAnsweredHold {
  return {
    ...pick(hold, ["repo", "target"]),
    why: WITHHELD,
    ...(hold.need === undefined ? {} : { need: scopeNeed(grant, hold.need) }),
    ...(hold.heldBy === undefined
      ? {}
      : { heldBy: pick(hold.heldBy, ["author", "at", "note"]) }),
  };
}

/**
 * A repository's entry; its path, which only tells two checkouts apart,
 * becomes its slug. `workOmitted` stays behind: it may count work about an
 * item outside the grant, whose rows are left out.
 */
function scopeRepo(
  grant: ViewerGrant,
  repository: string,
  repo: LineRepo,
): LineRepo {
  const { tracker, trackerKept, boardUnread } = repo;
  return {
    ...pick(repo, [
      "icon",
      "stages",
      "readyOmitted",
      "runId",
      "readAt",
      "unobserved",
      "triedAt",
    ]),
    slug: repo.slug,
    ...(repo.lastSlug !== undefined && grantAllows(grant, repo.lastSlug)
      ? { lastSlug: repo.lastSlug }
      : {}),
    path: repository,
    refused: hidden(repo.refused),
    failedReads: entries(repo.failedReads).map((read) => ({
      record: read.record,
      source: "",
      detail: WITHHELD,
    })),
    notes: [],
    ...(tracker == null
      ? {}
      : {
          tracker: {
            adapter: tracker.adapter,
            ...(tracker.repository !== undefined &&
            grantAllows(grant, tracker.repository)
              ? { repository: tracker.repository }
              : {}),
          },
        }),
    ...(boardUnread === undefined ? {} : { boardUnread: hidden(boardUnread) }),
    ...(trackerKept === undefined
      ? {}
      : {
          trackerKept: {
            ...pick(trackerKept, ["readAt", "runId"]),
            reason: WITHHELD,
          },
        }),
  };
}

function scopeLine(
  grant: ViewerGrant,
  repository: string,
  line: ReportedRepoLine,
): ReportedRepoLine {
  const holds = entries(line.answeredHolds).filter((hold) =>
    hold.need === undefined
      ? mayRead(grant, hold.target)
      : needVisible(grant, hold.need),
  );
  return {
    ...pick(line, ["runId", "startedAt", "finishedAt", "plugin", "exitStatus"]),
    repo: scopeRepo(grant, repository, line.repo),
    sessions: entries(line.sessions)
      .filter((row) => rowVisible(grant, row))
      .map((row) => scopeSession(grant, row)),
    needs: entries(line.needs)
      .filter((need) => needVisible(grant, need))
      .map((need) => scopeNeed(grant, need)),
    queue: entries(line.queue)
      .filter((row) => rowVisible(grant, row))
      .map((row) => scopeQueued(grant, row)),
    ready: entries(line.ready).map((card) => scopeReady(grant, card)),
    carried: entries(line.carried)
      .filter((row) => mayRead(grant, row.target))
      .map(scopeCarried),
    parks: entries(line.parks).map(scopePark),
    settled: entries(line.settled).flatMap(
      (entry) => scopeSettled(grant, entry) ?? [],
    ),
    answeredHolds: holds.map((hold) => scopeAnsweredHold(grant, hold)),
    ...(line.work === undefined
      ? {}
      : {
          work: entries(line.work)
            .filter((row) => rowVisible(grant, { ...row, target: row.item }))
            .map((row) => scopeWork(grant, row)),
        }),
  };
}

/** The fields of a drive's ledger that say where its pull request stands, without the driver, its passes or its account. */
const LEDGER_FIELDS = [
  "ledgerVersion",
  "generation",
  "pr",
  "round",
  "phase",
  "status",
  "updatedAt",
  "lastCountedHead",
  "verifiedSha",
  "reviewCarriedFrom",
  "readyMarkedRound",
  "parked",
  "resolvedParks",
  "roundPaths",
  "roundRecords",
] as const;

const PICKUP_FIELDS = [
  "id",
  "item",
  "claimedAt",
  "endedAt",
  "result",
  "openedAt",
] as const;

const LAUNCH_FIELDS = [
  "id",
  "action",
  "pr",
  "item",
  "createdAt",
  "claimedAt",
  "endedAt",
  "result",
  "resultAt",
  "openedAt",
] as const;

const CORRESPONDENCE_FIELDS = [
  "pr",
  "id",
  "body",
  "author",
  "association",
  "createdAt",
  "updatedAt",
  "url",
] as const;

/** The projection of one granted repository as the viewer may read it. */
export function scopeProjection(
  grant: ViewerGrant,
  projection: HostRepoProjection,
): HostRepoProjection {
  if (seesFleet(grant)) return projection;
  return {
    ...pick(projection, [
      "host",
      "incarnation",
      "repository",
      "foldVersion",
      "revision",
      "reportedAt",
    ]),
    line:
      projection.line === null
        ? null
        : scopeLine(grant, projection.repository, projection.line),
    ledgers: projection.ledgers.map((ledger) => ({
      ...pick(ledger, ["pr", "generation", "revision", "reportedAt"]),
      body: pick(ledger.body, LEDGER_FIELDS),
    })),
    pickups: projection.pickups
      .filter((pickup) => mayRead(grant, pickup.item))
      .map((pickup) => ({
        ...pick(pickup, PICKUP_FIELDS),
        ...pick(pickup, ["revision", "reportedAt"]),
      })),
    launches: projection.launches
      .filter((launch) => rowVisible(grant, { ...launch, target: launch.item }))
      .map((launch) => ({
        ...pick(launch, LAUNCH_FIELDS),
        ...pick(launch, ["revision", "reportedAt"]),
        item: itemOf(grant, launch.item),
        account: null,
      })),
  };
}

/** Whom an ended run handed its work to: a station, or a person's act, without the words of either. */
function scopeNext(grant: ViewerGrant, next: unknown): object | null {
  const handoff = asObject(next);
  if (handoff === null) return null;
  if (typeof handoff.address === "string")
    return mayRead(grant, handoff.address)
      ? { address: handoff.address }
      : null;
  return pick(handoff, ["person", "act"]);
}

/**
 * One row of the outcome log as the viewer may read it; `null` when it is
 * about a repository or an item outside the grant, or names no target at all
 * (a defect of the dispatcher). Its key is made of its public facts, since a
 * stored key can name a host or a path.
 */
export function scopeOutcome(
  grant: ViewerGrant,
  repository: string,
  row: Record<string, unknown>,
): Record<string, unknown> | null {
  if (seesFleet(grant)) return row;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const target = text(row.target);
  const about = { target, url: text(row.url) };
  const isPr = /^PR #\d+$/.test(target);
  if (target === "" || (!isPr && !rowVisible(grant, about))) return null;
  const merge = asObject(row.mergeAttempt);
  return {
    ...pick(row, [
      "kind",
      "at",
      "stage",
      "target",
      "event",
      "class",
      "durationMs",
      "rounds",
      "cause",
      "by",
      "read",
      "title",
    ]),
    repo: repository,
    key: [row.kind, repository, target, row.stage, row.event ?? "", row.at]
      .map(text)
      .join(" "),
    ...(mayRead(grant, about.url) && about.url !== ""
      ? { url: about.url }
      : {}),
    ...(row.next === undefined ? {} : { next: scopeNext(grant, row.next) }),
    ...(merge === null ? {} : { mergeAttempt: pick(merge, ["pr", "head"]) }),
    ...(row.kind === "ended" ? { record: "", account: "" } : { account: null }),
    reason: WITHHELD,
  };
}

type BodyScope = (
  grant: ViewerGrant,
  repository: string,
  body: Record<string, unknown>,
) => object | null;

/** How each kind of record a viewer reads is cut to what it may read; `null` when this one may not be read at all. */
const BODY_SCOPES: ReadonlyMap<string, BodyScope> = new Map<string, BodyScope>([
  [
    "line",
    (grant, repository, body) => {
      const line = normalizeReportedLine(body);
      return line === null ? null : scopeLine(grant, repository, line);
    },
  ],
  ["drive-ledger", (_grant, _repository, body) => pick(body, LEDGER_FIELDS)],
  [
    "pickup-progress",
    (grant, _repository, body) =>
      mayRead(grant, String(body.item)) ? pick(body, PICKUP_FIELDS) : null,
  ],
  [
    "launch",
    (grant, _repository, body) =>
      typeof body.pr === "number" || mayRead(grant, String(body.item))
        ? pick(body, LAUNCH_FIELDS)
        : null,
  ],
  [
    "correspondence",
    (_grant, _repository, body) => pick(body, CORRESPONDENCE_FIELDS),
  ],
  ["outcome", scopeOutcome],
]);

/**
 * One record envelope as the viewer may read it; `null` when it may not: a
 * receipt, a part of a line too long for one report (the projection beside it
 * carries the change), or a kind not listed here.
 */
export function scopeRecord(
  grant: ViewerGrant,
  record: FeedRecordEnvelope,
): FeedRecordEnvelope | null {
  if (seesFleet(grant)) return record;
  const raw = asObject(record.body);
  if (raw === null) return null;
  const scope = BODY_SCOPES.get(record.kind);
  const body = scope?.(grant, record.repository, raw) ?? null;
  if (body === null) return null;
  return {
    ...record,
    key:
      record.kind === "outcome" && "key" in body
        ? String(body.key)
        : record.key,
    body,
  };
}

/** One entry of a thread: a comment is on the forge, while a run's account and reason are the host's. */
export function scopeThreadEntry(
  grant: ViewerGrant,
  entry: FeedThreadEntry,
): FeedThreadEntry {
  if (seesFleet(grant) || entry.kind === "comment") return entry;
  return {
    ...entry,
    author: null,
    body: null,
    url: mayRead(grant, entry.url) ? entry.url : null,
    key: `${entry.host}:${entry.kind}:${entry.at}`,
  };
}

/** A host as the viewer may read it: that it reports on a granted repository, and how fresh that is. */
export function scopeHostInfo(
  grant: ViewerGrant,
  host: FeedHostInfo,
): FeedHostInfo {
  return seesFleet(grant) ? host : { ...host, version: null };
}
