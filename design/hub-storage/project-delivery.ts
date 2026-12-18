// Project the delivery measures from a replayed hub database. A measure
// whose inputs are missing, incomplete or disputed is null, never zero.
import type { Database } from "bun:sqlite";
import { isRecord } from "../../lib/record.ts";
import { EVENT_FAMILIES } from "./families.ts";
import { chargeKey, pullId } from "./fold-delivery.ts";
import { disputeKey, type Hub } from "./replay-delivery.ts";

export interface Settings {
  epochMs: number;
  names: Record<string, string>;
  stateMapping: { revision: number; committed: string[]; done: string[] };
  requiredChecks: readonly string[];
  verified: readonly {
    provider: string;
    accountId: string;
    chargeId: string;
  }[];
}
export interface Projection {
  trackerState: string | null;
  scope: {
    current: string | null;
    revisions: { event: string; effectiveMinute: number; required: string[] }[];
  };
  reviews: {
    history: string[];
    coveringCurrentHead: Record<string, string[] | null>;
  };
  reviewAttempts: Record<
    string,
    { attempts: number; confirmedMicros: number | null }
  >;
  charges: Record<
    string,
    { revision: number; minute: number; micros: number; reports: number }
  >;
  cost: {
    confirmedSubtotalMicros: number | null;
    reportedUnconfirmedMicros: number | null;
    incompleteReports: string[];
    totalMicros: number | null;
    perDeliveredUnitMicros: number | null;
  };
  merges: { pull: string; minute: number; before: string; after: string }[];
  checksAtMerge: Record<string, string | null>;
  acceptance: { coversCurrentScope: boolean; minute: number } | null;
  /** Epics whose current scope the hub accepted; not a Delivery Unit count. */
  acceptedEpics: number | null;
  /** Withheld until the unit function and its inputs exist. */
  deliveredUnits: number | null;
  commitmentToAcceptanceMinutes: number | null;
  refused: string[];
  disputed: string[];
}

interface Observed {
  p: string;
  binding: string;
  event_id: string;
  source: string;
  revision: number;
  occurred_ms: number | null;
  observed_ms: number;
  coverage: string;
  work_id: string | null;
  attempt_no: number | null;
  details: string;
}

/**
 * Each source event once, at its highest revision. An event whose highest
 * revision holds disputed content is absent until a higher revision arrives.
 */
function latest(db: Database, prefix: string, off: ReadonlySet<string>) {
  const rows = db
    .query(`SELECT * FROM observation o WHERE event_id LIKE ? AND revision=(SELECT max(revision)
      FROM observation i WHERE i.p=o.p AND i.source=o.source AND i.event_id=o.event_id)
      ORDER BY p, source, event_id`)
    .all(`["${prefix}",%`) as Observed[];
  return rows
    .filter(
      (row) =>
        !off.has(disputeKey(row.p, row.source, row.event_id, row.revision)),
    )
    .map((row) => {
      const d: unknown = JSON.parse(row.details);
      return { ...row, d: isRecord(d) ? d : {} };
    });
}

// Code-unit order, never the runtime locale: replay output must be identical everywhere.
export const byCodeUnit = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0;
const sorted = (values: Iterable<string>) =>
  [...new Set(values)].sort(byCodeUnit);
const byOccurrence = (a: Observed, b: Observed) =>
  Number(a.occurred_ms) - Number(b.occurred_ms);
const attemptOf = (row: Observed) => `${row.work_id}/${row.attempt_no}`;

type Latest = ReturnType<typeof latest>[number];
type Attempt = [string, number];

/** The pulls a scope revision requires, as `repo#number`. */
const pullList = (pulls: unknown) =>
  (Array.isArray(pulls) ? pulls : [])
    .filter(isRecord)
    .map((pull) =>
      pullId(String(pull.forgeId), String(pull.repo), Number(pull.prNumber)),
    )
    .sort(byCodeUnit);
const pullsOf = (row: { d: Record<string, unknown> } | undefined) =>
  pullList(row?.d.requiredPulls);

/** What every projection step shares: the hub, its settings and helpers. */
interface View {
  db: Database;
  epic: string;
  s: Settings;
  name(sha: unknown): string;
  minute(ms: number): number;
  off: ReadonlySet<string>;
  confirmed(works: string[]): number | null;
  confirmedBy(attempts: Attempt[]): number | null;
}

function viewOf({ db, epic, disputedKeys }: Hub, s: Settings): View {
  return {
    db,
    epic,
    s,
    off: disputedKeys,
    name: (sha) => s.names[String(sha)] ?? String(sha),
    minute: (ms) => Math.floor((ms - s.epochMs) / 60000),
    confirmed: (works) =>
      works.length
        ? one<number>(
            db,
            `SELECT CASE WHEN max(conflicted)=0 THEN sum(amount_micro) END FROM charge
          WHERE binding=? AND currency='USD' AND work_id IN (SELECT value FROM json_each(?))`,
            epic,
            JSON.stringify(works),
          )
        : null,
    // Only charges the attempts themselves reported count for them, so one
    // work's spend on another head is never added to this one.
    confirmedBy: (attempts) =>
      attempts.length
        ? one<number>(
            db,
            `SELECT CASE WHEN max(conflicted)=0 THEN sum(amount_micro) END FROM charge c
          WHERE binding=? AND currency='USD' AND EXISTS (
            SELECT 1 FROM observation o, json_each(?) j
            WHERE json_extract(o.event_id,'$[0]')='charge'
              AND json_extract(o.event_id,'$[1]')=c.provider
              AND json_extract(o.event_id,'$[2]')=c.account_id
              AND json_extract(o.event_id,'$[3]')=c.charge_id
              AND o.work_id=json_extract(j.value,'$[0]')
              AND o.attempt_no=json_extract(j.value,'$[1]'))`,
            epic,
            JSON.stringify(attempts),
          )
        : null,
  };
}

function one<T>(db: Database, sql: string, ...args: (string | number)[]) {
  return (db.query(sql).values(...args)[0]?.[0] ?? null) as T | null;
}

export function project(hub: Hub, s: Settings): Projection {
  const view = viewOf(hub, s);
  const { db, epic, off } = view;
  const trackerState = one<string>(
    db,
    `SELECT source_state FROM source_item WHERE source_kind='issue' AND item=?`,
    epic,
  );
  const history = latest(db, "history", off);
  // The newest tracker observation must list its whole history; a partial
  // slice can omit a later scope change and is not a smaller commitment.
  const newest = latest(db, "historycov", off).sort(
    (a, b) => a.revision - b.revision,
  );
  const known = newest.at(-1)?.coverage === "complete";
  const scopes = known
    ? history.filter((row) => row.d.eventKind === "scope").sort(byOccurrence)
    : [];
  const current = scopes.at(-1);
  const pulls = new Map(
    (
      db
        .query(
          `SELECT item, head_sha FROM source_item WHERE source_kind='pull'`,
        )
        .values() as [string, string][]
    ).map(([item, head]) => [item, head]),
  );
  const checks = latest(db, "check", off).filter(
    (row) => row.d.checkId === "review",
  );
  const cost = costOf(view);
  const merges = mergesOf(view);
  const acceptance = known ? acceptanceOf(view, current) : null;
  const merged = new Set(merges.map((merge) => merge.pull));
  const accepted =
    acceptance?.coversCurrentScope &&
    pullsOf(current).every((pull) => merged.has(pull)) &&
    s.stateMapping.done.includes(String(trackerState));
  return {
    trackerState,
    scope: scopeOf(view, scopes),
    reviews: reviewsOf(view, checks, pulls, pullsOf(current), known),
    reviewAttempts: reviewAttemptsOf(view, checks),
    charges: chargesOf(view),
    // The unit function and its inputs are deferred, so no cost per unit.
    cost: { ...cost, perDeliveredUnitMicros: null },
    merges,
    checksAtMerge: checksAtMergeOf(view, pullsOf(current), pulls),
    acceptance: acceptance && {
      coversCurrentScope: acceptance.coversCurrentScope,
      minute: acceptance.minute,
    },
    acceptedEpics: accepted ? 1 : null,
    deliveredUnits: null,
    commitmentToAcceptanceMinutes: commitmentOf(s, history, acceptance),
    refused: sorted(hub.refused),
    disputed: sorted(hub.disputed),
  };
}

function scopeOf(view: View, scopes: Latest[]): Projection["scope"] {
  const current = scopes.at(-1);
  return {
    current: current ? String(current.d.eventId) : null,
    revisions: scopes.map((row) => ({
      event: String(row.d.eventId),
      effectiveMinute: view.minute(Number(row.occurred_ms)),
      required: pullsOf(row),
    })),
  };
}

const ENDED = ["dismissed", "superseded"];

function reviewsOf(
  { db, name, off }: View,
  checks: Latest[],
  heads: Map<string, string>,
  pulls: string[],
  scopeKnown: boolean,
): Projection["reviews"] {
  const approvals = latest(db, "approval", off).filter(
    (row) => row.d.reviewedHeadSha || ENDED.includes(String(row.d.action)),
  );
  // A review that a later event dismissed or superseded is history, not cover.
  const effective = (row: Latest) =>
    row.d.action === "approved" &&
    !approvals.some(
      (end) =>
        end.binding === row.binding &&
        ENDED.includes(String(end.d.action)) &&
        end.d.reviewId === row.d.reviewId &&
        Number(end.occurred_ms) >= Number(row.occurred_ms),
    );
  // A host check names no pull, so it binds to a pull only through the head
  // it checked, and only when exactly one pull has that head. A forge
  // approval binds to the pull it was posted on. An unknown head, a shared
  // head or incomplete approval lifecycle withholds attribution.
  const covering = (pull: string) => {
    const head = heads.get(pull);
    if (head === undefined) return null;
    const sharing = [...heads.values()].filter((h) => h === head).length;
    const lifecycle = approvals.filter(
      (row) =>
        row.binding === pull &&
        (row.d.action === "approved" || ENDED.includes(String(row.d.action))),
    );
    if (sharing > 1 || lifecycle.some((row) => row.coverage !== "complete"))
      return null;
    return sorted([
      ...checks
        .filter((row) => row.d.outcome === "passed" && row.d.headSha === head)
        .map(attemptOf),
      ...lifecycle
        .filter((row) => effective(row) && row.d.reviewedHeadSha === head)
        .map((row) => `forge ${row.d.eventId}`),
    ]);
  };
  return {
    history: sorted([
      ...checks.map(
        (row) =>
          `check ${attemptOf(row)} at ${name(row.d.headSha)}: ${row.d.outcome}`,
      ),
      ...approvals
        .filter((row) => row.d.reviewedHeadSha)
        .map(
          (row) =>
            `forge ${row.d.eventId} at ${name(row.d.reviewedHeadSha)}: ${row.d.action}`,
        ),
    ]),
    coveringCurrentHead: Object.fromEntries(
      pulls.map((pull) => [pull, scopeKnown ? covering(pull) : null]),
    ),
  };
}

function reviewAttemptsOf(
  { name, confirmedBy }: View,
  checks: Latest[],
): Projection["reviewAttempts"] {
  const reviewAttempts: Projection["reviewAttempts"] = {};
  for (const head of sorted(checks.map((row) => name(row.d.headSha)))) {
    const at = checks.filter((row) => name(row.d.headSha) === head);
    const attempts = new Map(
      at.map((row): [string, Attempt] => [
        attemptOf(row),
        [String(row.work_id), Number(row.attempt_no)],
      ]),
    );
    reviewAttempts[head] = {
      attempts: attempts.size,
      confirmedMicros: confirmedBy([...attempts.values()]),
    };
  }
  return reviewAttempts;
}

function chargesOf({ db, epic, minute }: View): Projection["charges"] {
  const charges: Projection["charges"] = {};
  // Reports stay in history per reporter and revision; the charge counts once.
  for (const [provider, account, id, revision, occurred, micros, reports] of db
    .query(`SELECT provider, account_id, charge_id, revision, occurred_ms, amount_micro,
        (SELECT count(*) FROM observation o
         WHERE json_extract(o.event_id,'$[0]')='charge' AND json_extract(o.event_id,'$[1]')=c.provider
           AND json_extract(o.event_id,'$[2]')=c.account_id AND json_extract(o.event_id,'$[3]')=c.charge_id)
      FROM charge c WHERE binding=? ORDER BY provider, account_id, charge_id`)
    .values(epic) as [string, string, string, number, number, number, number][])
    charges[`${provider}/${account}/${id}`] = {
      revision,
      minute: minute(occurred),
      micros,
      reports,
    };
  return charges;
}

function mergesOf({ db, name, minute, off }: View): Projection["merges"] {
  return latest(db, "landed", off)
    .sort(byOccurrence)
    .map((row) => ({
      pull: row.binding,
      minute: minute(Number(row.occurred_ms)),
      before: name(row.d.beforeSha),
      after: name(row.d.afterSha),
    }));
}

/**
 * Each required check's last status seen for the merged head by the time of
 * the merge. The merge passed only when every required check did.
 */
function checksAtMergeOf(
  { db, s, off }: View,
  required: string[],
  pulls: Map<string, string>,
): Projection["checksAtMerge"] {
  const landed = new Map(
    latest(db, "landed", off).map((row) => [
      row.binding,
      { at: Number(row.occurred_ms), head: String(row.d.headSha) },
    ]),
  );
  const ci = (
    db
      .query(`SELECT p, source, event_id, revision, binding,
        json_extract(details,'$.headSha'), json_extract(details,'$.status'), observed_ms,
        json_extract(event_id,'$[2]')
      FROM observation WHERE source LIKE '["ci",%' ORDER BY observed_ms, revision`)
      .values() as [
      string,
      string,
      string,
      number,
      string,
      string,
      string,
      number,
      string,
    ][]
  ).filter(
    ([p, source, event, revision]) =>
      !off.has(disputeKey(p, source, event, revision)),
  );
  const repoOf = (pull: string) =>
    one<string>(db, `SELECT repo FROM source_item WHERE item=?`, pull);
  const checksAtMerge: Projection["checksAtMerge"] = {};
  for (const pull of required) {
    const merge = landed.get(pull);
    const repo = repoOf(pull);
    checksAtMerge[pull] = null;
    if (!merge || !repo || !pulls.has(pull) || s.requiredChecks.length === 0)
      continue;
    // A check observation carries no transition time (occurred_ms is null),
    // so the merge is credited only with a status already observed when it
    // landed. A later observation, even of an earlier run, is not evidence
    // the merge had; the status stays null rather than borrowed.
    const last = s.requiredChecks.map(
      (check) =>
        ci
          .filter(
            ([, , , , binding, sha, , observed, name]) =>
              binding === repo &&
              sha === merge.head &&
              observed <= merge.at &&
              name === check,
          )
          .at(-1)?.[6],
    );
    if (last.some((status) => status === undefined)) continue;
    checksAtMerge[pull] = last.every((status) => status === "passed")
      ? "passed"
      : (last.find((status) => status !== "passed") ?? null);
  }
  return checksAtMerge;
}

function commitmentOf(
  s: Settings,
  history: Latest[],
  acceptance: ReturnType<typeof acceptanceOf>,
): number | null {
  // First entry needs complete history; a later partial list cannot prove it.
  const entries = history
    .filter(
      (row) =>
        row.d.eventKind === "workflow" &&
        row.coverage === "complete" &&
        s.stateMapping.committed.includes(String(row.d.state)),
    )
    .map((row) => Number(row.occurred_ms));
  const first = entries.length ? Math.min(...entries) : null;
  const accepted = acceptance?.coversCurrentScope
    ? acceptance.completedAtMs
    : null;
  return first !== null && accepted !== null
    ? (accepted - first) / 60000
    : null;
}

function workOfKind(db: Database, epic: string, kind: string): string[] {
  return (
    db
      .query(
        `SELECT work_id FROM work_order WHERE target=? AND json_extract(eligibility,'$.kind')=? ORDER BY work_id`,
      )
      .values(epic, kind) as [string][]
  ).map(([work]) => work);
}

/** An attempt is billed only by a complete run report that names its charges. */
function incompleteReportsOf(
  { db, off }: View,
  reviewWork: string[],
  reported: Latest[],
): string[] {
  const launched = db
    .query(
      `SELECT work_id, attempt_no FROM attempt WHERE work_id IN (SELECT value FROM json_each(?))`,
    )
    .values(JSON.stringify(reviewWork)) as [string, number][];
  const results = latest(db, "result", off);
  const of = (work: string, attempt: number) => (row: Observed) =>
    row.work_id === work && row.attempt_no === attempt;
  return sorted(
    launched
      .filter(
        ([work, attempt]) =>
          !results.some(
            (r) => of(work, attempt)(r) && r.coverage === "complete",
          ) || !reported.some(of(work, attempt)),
      )
      .map(([work, attempt]) => `${work}/${attempt}`),
  );
}

/** Unverified claims by charge; reporters that disagree on one leave it unknown. */
function unverifiedClaims(s: Settings, reported: Latest[]) {
  const verified = new Set(s.verified.map(chargeKey));
  const claims = new Map<string, Set<number>>();
  for (const row of reported) {
    const key = chargeKey({
      provider: String(row.d.provider),
      accountId: String(row.d.accountId),
      chargeId: String(row.d.chargeId),
    });
    if (verified.has(key)) continue;
    claims.set(
      key,
      (claims.get(key) ?? new Set()).add(Number(row.d.amountMicros)),
    );
  }
  return [...claims.values()].map((set) => [...set]);
}

function reportedUnconfirmedOf(s: Settings, reported: Latest[]): number | null {
  const amounts = unverifiedClaims(s, reported);
  return amounts.every((set) => set.length === 1)
    ? amounts.reduce((sum, [amount = 0]) => sum + amount, 0)
    : null;
}

function costOf(
  view: View,
): Omit<Projection["cost"], "perDeliveredUnitMicros"> {
  const { db, s, epic, confirmed, off } = view;
  const reviewWork = workOfKind(db, epic, "review");
  const reported = latest(db, "charge", off);
  const incompleteReports = incompleteReportsOf(view, reviewWork, reported);
  const reportedUnconfirmedMicros = reportedUnconfirmedOf(s, reported);
  const confirmedSubtotalMicros = confirmed(reviewWork);
  return {
    confirmedSubtotalMicros,
    reportedUnconfirmedMicros,
    incompleteReports,
    // A zero sum is not proof that every claim is verified: a total needs
    // no unverified claim at all, whatever its amount.
    totalMicros:
      incompleteReports.length === 0 &&
      unverifiedClaims(s, reported).length === 0
        ? confirmedSubtotalMicros
        : null,
  };
}

/**
 * A completed acceptance task is not a verdict: the hub's own published and
 * settled `accepted` record for the same evidence revision is.
 */
function acceptanceOf(
  { db, epic, minute, off }: View,
  current: { d: Record<string, unknown>; revision: number } | undefined,
) {
  const done = latest(db, "result", off).filter(
    (row) => row.d.outcome === "completed" && row.work_id !== null,
  );
  const accepts = new Set(workOfKind(db, epic, "accept"));
  const settled = (row: Latest) =>
    one<string>(
      db,
      `SELECT json_extract(body,'$.disposition') FROM event_record
        WHERE p='work' AND family='${EVENT_FAMILIES["published-verdict"].name}' AND entity=? AND revision=?`,
      String(row.work_id),
      Number(row.d.evidenceRevision),
    ) === "accepted";
  const verdict = done
    .filter((row) => accepts.has(String(row.work_id)) && settled(row))
    .sort(byOccurrence)
    .at(-1);
  if (!verdict) return null;
  // The verdict names the evidence revision it saw; the hub's own offer
  // record says which scope revision, criteria digest and pulls it carried.
  const [scope, revision, criteriaDigest, requiredPulls] =
    db
      .query(`SELECT json_extract(body,'$.scope'), json_extract(body,'$.revision'),
        json_extract(body,'$.criteriaDigest'), json_extract(body,'$.requiredPulls')
        FROM event_record
        WHERE p='work' AND family='${EVENT_FAMILIES["offered-scope"].name}' AND entity=? AND revision=?`)
      .values(String(verdict.work_id), Number(verdict.d.evidenceRevision))[0] ??
    [];
  const offered =
    typeof requiredPulls === "string"
      ? JSON.parse(requiredPulls)
      : requiredPulls;
  return {
    coversCurrentScope:
      current !== undefined &&
      scope === current.d.eventId &&
      revision === current.revision &&
      criteriaDigest === current.d.criteriaDigest &&
      JSON.stringify(pullList(offered)) === JSON.stringify(pullsOf(current)),
    minute: minute(Number(verdict.occurred_ms)),
    completedAtMs: Number(verdict.occurred_ms),
  };
}
