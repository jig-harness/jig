/**
 * What a viewer with a list grant receives of a granted repository's records
 * (design/dispatch-dashboard.md § A front on a private network).
 *
 * A grant of `all` is the fleet view: its records pass whole. A grant that
 * lists repositories gets their public facts, which are the ones already on
 * the forge or the tracker, and the line's own standing words (a stage, a
 * class, a time). Everything that says how a machine runs stays behind: an
 * account and its walls, a workspace, a terminal, a path, a process, a host's
 * slots, its release, how its tick ended, a receipt, and every sentence a
 * tick or a run wrote for its owner, since those name any of the above.
 *
 * Each record is rebuilt from a table of its public fields and the shape each
 * must have (`feed-shapes.ts`), so a field, a cause, an event or a framer that
 * the contract gains later is private until it is listed here. A required
 * string the viewer may not read becomes `WITHHELD`, so a reader of the
 * contract still reads the record. A row about anything but a pull request or
 * an item of a granted repository is dropped, and so is a reference to one in
 * a row that stays.
 */
import {
  type FeedHostInfo,
  type FeedRecordEnvelope,
  type HostRepoProjection,
  normalizeReportedLine,
  type ProjectedLaunch,
  type ProjectedPickup,
  type StampedThreadRow,
} from "./feed-fold.ts";
import type { ViewerGrant } from "./feed-grants.ts";
import {
  ANSWERS,
  isPublicCause,
  PUBLIC_NEEDS,
  scopeLine,
} from "./feed-scope-line.ts";
import {
  actWord,
  address,
  always,
  count,
  flag,
  item,
  link,
  listOf,
  orWithheld,
  plain,
  posted,
  readsItem,
  readsCommentLink,
  readsRow,
  record,
  type Shape,
  type Shapes,
  shaped,
  target,
  time,
  WITHHELD,
} from "./feed-shapes.ts";
import { parseJsonBody } from "./feed-wire.ts";
import { asObject } from "./host-wire.ts";

/** Whether `grant` is the fleet view, which reads every fact of every host. */
export function seesFleet(grant: ViewerGrant): boolean {
  return grant.repositories === "all";
}

/** A drive's ledger, which the drive keeps in a comment on its pull request: where the work stands, without the driver, its passes or its account. */
const LEDGER: Shapes<Record<string, unknown>> = {
  ledgerVersion: count,
  generation: count,
  pr: count,
  round: count,
  phase: plain,
  status: plain,
  updatedAt: time,
  lastCountedHead: plain,
  verifiedSha: plain,
  reviewCarriedFrom: plain,
  readyMarkedRound: count,
  parked: listOf(
    record<Record<string, unknown>>({
      key: posted,
      kind: plain,
      reason: posted,
      round: count,
      person: posted,
      at: time,
      class: plain,
      record: posted,
      digest: plain,
    }),
  ),
  resolvedParks: listOf(
    record<Record<string, unknown>>({
      key: posted,
      kind: plain,
      reason: posted,
      class: plain,
      digest: plain,
      parkedAt: time,
      outcome: plain,
      answers: ANSWERS,
      answeredAt: time,
      resolvedAt: time,
    }),
  ),
  roundPaths: listOf(
    record({ round: count, paths: listOf(posted), severe: flag }),
  ),
  roundRecordsLost: count,
  roundRecords: listOf(
    record<Record<string, unknown>>({
      round: count,
      head: plain,
      at: time,
      newComments: count,
      unresolved: count,
      buildFailed: flag,
      conflict: flag,
      gaps: record({
        newComments: plain,
        unresolved: plain,
        buildFailed: plain,
        conflict: plain,
      }),
      seenComment: count,
    }),
  ),
};

const PICKUP: Shapes<Omit<ProjectedPickup, "revision" | "reportedAt">> = {
  id: plain,
  item: orWithheld(item),
  claimedAt: time,
  endedAt: time,
  result: plain,
  openedAt: time,
};

const LAUNCH: Shapes<Omit<ProjectedLaunch, "revision" | "reportedAt">> = {
  id: plain,
  action: plain,
  pr: count,
  item,
  createdAt: time,
  claimedAt: time,
  endedAt: time,
  result: plain,
  resultAt: time,
  openedAt: time,
  account: always(null),
};

/** A comment as the forge shows it. */
const CORRESPONDENCE = {
  pr: count,
  id: count,
  body: posted,
  author: posted,
  association: plain,
  createdAt: time,
  updatedAt: time,
  url: link,
};

const readsLaunch = (
  grant: ViewerGrant,
  launch: { pr?: unknown; item?: unknown },
): boolean => typeof launch.pr === "number" || readsItem(grant, launch.item);

/** The projection of one granted repository as the viewer may read it. */
export function scopeProjection(
  grant: ViewerGrant,
  projection: HostRepoProjection,
): HostRepoProjection {
  if (seesFleet(grant)) return projection;
  const { host, incarnation, repository, foldVersion, revision, reportedAt } =
    projection;
  return {
    host,
    incarnation,
    repository,
    foldVersion,
    revision,
    reportedAt,
    line:
      projection.line === null
        ? null
        : scopeLine(grant, repository, projection.line),
    ledgers: projection.ledgers.map((ledger) => ({
      pr: ledger.pr,
      generation: ledger.generation,
      revision: ledger.revision,
      reportedAt: ledger.reportedAt,
      body: shaped(LEDGER, ledger.body, grant),
    })),
    pickups: projection.pickups
      .filter((pickup) => readsItem(grant, pickup.item))
      .map((pickup) => ({
        ...shaped(PICKUP, pickup, grant),
        revision: pickup.revision,
        reportedAt: pickup.reportedAt,
      })),
    launches: projection.launches
      .filter((launch) => readsLaunch(grant, launch))
      .map((launch) => ({
        ...shaped(LAUNCH, launch, grant),
        revision: launch.revision,
        reportedAt: launch.reportedAt,
      })),
  };
}

/** Whom an ended run handed its work to: a station, a person with the act alone, or nobody, without the words of any. */
const NEXT: Shape = (value, grant) => {
  const handoff = asObject(value);
  if (handoff === null) return value === undefined ? undefined : null;
  if (handoff.address !== undefined) {
    const station = address(handoff.address, grant);
    return station == null ? null : { address: station };
  }
  return handoff.person === undefined
    ? { none: WITHHELD }
    : {
        person:
          handoff.person === "repository maintainer"
            ? handoff.person
            : WITHHELD,
        act: actWord(handoff.act, grant),
      };
};

/** The events about a piece of the repository's work. The ones about the machine, its accounts or its failed calls are not here. */
const PUBLIC_EVENTS: ReadonlySet<string> = new Set([
  ...Object.keys(PUBLIC_NEEDS).filter(isPublicCause),
  "waiting",
  "drifting",
  "ready",
  "nudge",
  "outlived",
  "held",
  "hold-ended",
  "need-opened",
  "need-closed",
  "followup-released",
  "park-answered",
  "park-provisional",
  "park-resolved-thread",
  "park-removed",
  ...[
    "intent",
    "merged",
    "closed",
    "audited",
    "refused",
    "exhausted",
    "mismatch",
  ].map((state) => `delegated merge ${state}`),
]);

const OUTCOME: Shapes<Record<string, unknown>> = {
  kind: plain,
  at: time,
  stage: plain,
  target: orWithheld(target),
  event: plain,
  class: plain,
  durationMs: count,
  rounds: count,
  cause: plain,
  by: plain,
  title: posted,
  url: (value, grant) => link(value, grant) ?? undefined,
  next: NEXT,
  mergeAttempt: record({ pr: count, head: plain }),
  park: record({
    key: posted,
    class: plain,
    digest: plain,
    parkedAt: time,
    outcome: plain,
    form: plain,
    recommended: flag,
    note: flag,
  }),
  reason: always(WITHHELD),
};

/** A launch record's id, as the dispatcher makes one: a time and eight random characters. */
const RECORD_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

/** Where the hub holds a reported row. */
export interface RowPlace {
  readonly host: string;
  readonly repository: string;
  readonly revision: number;
}

/**
 * One row of the outcome log as the viewer may read it; `null` when it is
 * about a repository or an item outside the grant, about the host, or about
 * no target at all (a defect of the dispatcher).
 *
 * A stored key can name a host, an account or a path, so the row gets another:
 * its public facts and what tells it from a row with the same facts. A run's
 * row is written again when its result comes late, so it is told by its launch
 * record, whose id is public; an event's is written once, so its revision does.
 */
export function scopeOutcome(
  grant: ViewerGrant,
  place: RowPlace,
  row: Record<string, unknown>,
): Record<string, unknown> | null {
  if (seesFleet(grant)) return row;
  const ended = row.kind === "ended";
  if (
    !readsRow(grant, { ...row, repo: place.repository }) ||
    (!ended && !PUBLIC_EVENTS.has(String(row.event)))
  )
    return null;
  const facts = shaped(OUTCOME, row, grant);
  const run =
    ended && typeof row.record === "string" && RECORD_ID.test(row.record)
      ? row.record
      : String(place.revision);
  return {
    ...facts,
    repo: place.repository,
    key: [
      facts.kind,
      place.repository,
      facts.target,
      facts.stage,
      facts.event ?? "",
      facts.at,
      `${place.host}:${run}`,
    ].join(" "),
    ...(ended ? { record: "", account: "" } : { account: null }),
  };
}

/** A record's body and its key as the viewer may read them. */
interface Scoped {
  readonly key: string;
  readonly body: object;
}

type BodyScope = (
  grant: ViewerGrant,
  place: RowPlace,
  body: Record<string, unknown>,
) => Scoped | null;

/** How each kind of record a viewer reads is cut to what it may read, its key made of the same facts; `null` when this one may not be read at all. */
const BODY_SCOPES: ReadonlyMap<string, BodyScope> = new Map<string, BodyScope>([
  [
    "line",
    (grant, { repository }, body) => {
      const line = normalizeReportedLine(body);
      return line === null
        ? null
        : { key: "latest", body: scopeLine(grant, repository, line) };
    },
  ],
  [
    "drive-ledger",
    (grant, _place, body) =>
      typeof body.pr === "number"
        ? { key: String(body.pr), body: shaped(LEDGER, body, grant) }
        : null,
  ],
  [
    "pickup-progress",
    (grant, _place, body) => {
      if (!readsItem(grant, body.item)) return null;
      const pickup = shaped(PICKUP, body, grant);
      return { key: JSON.stringify([pickup.id, pickup.item]), body: pickup };
    },
  ],
  [
    "launch",
    (grant, _place, body) => {
      if (!readsLaunch(grant, body)) return null;
      const launch = shaped(LAUNCH, body, grant);
      return { key: String(launch.id), body: launch };
    },
  ],
  [
    "correspondence",
    (grant, place, body) => {
      if (
        typeof body.pr !== "number" ||
        !readsCommentLink(grant, body.url, place.repository, body.pr)
      )
        return null;
      const comment = shaped(CORRESPONDENCE, body, grant);
      return { key: JSON.stringify([comment.pr, comment.id]), body: comment };
    },
  ],
  [
    "outcome",
    (grant, place, body) => {
      const row = scopeOutcome(grant, place, body);
      return row === null ? null : { key: String(row.key), body: row };
    },
  ],
]);

/**
 * One record envelope as the viewer may read it; `null` when it may not: a
 * receipt, a part of a line too long for one report (the projection beside it
 * carries the change), or a kind not listed here.
 */
export function scopeRecord(
  grant: ViewerGrant,
  envelope: FeedRecordEnvelope,
): FeedRecordEnvelope | null {
  if (seesFleet(grant)) return envelope;
  const raw = asObject(envelope.body);
  const scoped =
    raw === null
      ? null
      : (BODY_SCOPES.get(envelope.kind)?.(grant, envelope, raw) ?? null);
  return scoped === null ? null : { ...envelope, ...scoped };
}

/** One stored row of a thread as the viewer may read it, before the thread is folded from it: what `snapshot` and `changes` withhold never becomes an entry. */
export function scopeThreadRow(
  grant: ViewerGrant,
  repository: string,
  row: StampedThreadRow,
): StampedThreadRow | null {
  if (seesFleet(grant)) return row;
  const raw = parseJsonBody(row.body);
  const scoped =
    raw === null
      ? null
      : (BODY_SCOPES.get(row.kind)?.(
          grant,
          { host: row.host, repository, revision: row.revision },
          raw,
        ) ?? null);
  return scoped === null
    ? null
    : { ...row, key: scoped.key, body: JSON.stringify(scoped.body) };
}

/** Whether the viewer may ask for the thread of `key`: an item of a granted repository, or of a tracker that names none. */
export const readsThreadItem = (grant: ViewerGrant, key: string): boolean =>
  seesFleet(grant) || readsItem(grant, key);

/** A host as the viewer may read it: that it reports on a granted repository, and how fresh that is. */
export function scopeHostInfo(
  grant: ViewerGrant,
  host: FeedHostInfo,
): FeedHostInfo {
  return seesFleet(grant) ? host : { ...host, version: null };
}
