// Project the delivery measures from a replayed hub database. A measure
// whose inputs are missing, incomplete or disputed is null, never zero.
import type { Database } from "bun:sqlite";
import { isRecord } from "../../lib/record.ts";
import { chargeKey } from "./fold-delivery.ts";
import type { Hub } from "./replay-delivery.ts";

export interface Settings {
  epochMs: number;
  names: Record<string, string>;
  stateMapping: { revision: number; committed: string[]; done: string[] };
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
  deliveredUnits: number | null;
  commitmentToAcceptanceMinutes: number | null;
  refused: string[];
  disputed: string[];
}

interface Observed {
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

/** Each source event once, at its highest revision. */
function latest(db: Database, prefix: string) {
  const rows = db
    .query(`SELECT * FROM observation o WHERE event_id LIKE ? AND revision=(SELECT max(revision)
      FROM observation i WHERE i.p=o.p AND i.source=o.source AND i.event_id=o.event_id)
      ORDER BY p, source, event_id`)
    .all(`["${prefix}",%`) as Observed[];
  return rows.map((row) => {
    const d: unknown = JSON.parse(row.details);
    return { ...row, d: isRecord(d) ? d : {} };
  });
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const byOccurrence = (a: Observed, b: Observed) =>
  Number(a.occurred_ms) - Number(b.occurred_ms);
const attemptOf = (row: Observed) => `${row.work_id}/${row.attempt_no}`;

type Latest = ReturnType<typeof latest>[number];

/** The pulls a scope revision requires, as `repo#number`. */
const pullsOf = (row: Latest | undefined) =>
  ((row?.d.requiredPulls ?? []) as { repo: string; prNumber: number }[]).map(
    (pull) => `${pull.repo}#${pull.prNumber}`,
  );

/** What every projection step shares: the hub, its settings and helpers. */
interface View {
  db: Database;
  epic: string;
  s: Settings;
  name(sha: unknown): string;
  minute(ms: number): number;
  confirmed(works: string[]): number | null;
}

function viewOf({ db, epic }: Hub, s: Settings): View {
  return {
    db,
    epic,
    s,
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
  };
}

function one<T>(db: Database, sql: string, ...args: (string | number)[]) {
  return (db.query(sql).values(...args)[0]?.[0] ?? null) as T | null;
}

export function project(hub: Hub, s: Settings): Projection {
  const view = viewOf(hub, s);
  const { db, epic } = view;
  const trackerState = one<string>(
    db,
    `SELECT source_state FROM source_item WHERE source_kind='issue' AND item=?`,
    epic,
  );
  const history = latest(db, "history");
  const scopes = history
    .filter((row) => row.d.eventKind === "scope")
    .sort(byOccurrence);
  const current = scopes.at(-1);
  const heads = new Map(
    db
      .query(`SELECT item, head_sha FROM source_item WHERE source_kind='pull'`)
      .values() as [string, string][],
  );
  const checks = latest(db, "check").filter(
    (row) => row.d.checkId === "review",
  );
  const cost = costOf(view);
  const merges = mergesOf(view);
  const acceptance = acceptanceOf(db, epic, current, view.minute);
  const merged = new Set(merges.map((merge) => merge.pull));
  const deliveredUnits =
    acceptance?.coversCurrentScope &&
    pullsOf(current).every((pull) => merged.has(pull)) &&
    s.stateMapping.done.includes(String(trackerState))
      ? 1
      : null;
  return {
    trackerState,
    scope: scopeOf(view, scopes),
    reviews: reviewsOf(view, checks, heads, pullsOf(current)),
    reviewAttempts: reviewAttemptsOf(view, checks),
    charges: chargesOf(view),
    cost: {
      ...cost,
      perDeliveredUnitMicros:
        cost.totalMicros !== null && deliveredUnits
          ? cost.totalMicros / deliveredUnits
          : null,
    },
    merges,
    checksAtMerge: checksAtMergeOf(db, pullsOf(current), heads),
    acceptance: acceptance && {
      coversCurrentScope: acceptance.coversCurrentScope,
      minute: acceptance.minute,
    },
    deliveredUnits,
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

function reviewsOf(
  { db, name }: View,
  checks: Latest[],
  heads: Map<string, string>,
  pulls: string[],
): Projection["reviews"] {
  const approvals = latest(db, "approval").filter(
    (row) => row.d.reviewedHeadSha,
  );
  // A host check names no pull, so it binds to a pull only through the head
  // it checked. A forge approval binds to the pull it was posted on. An
  // unknown head withholds attribution for that pull.
  const covering = (pull: string) => {
    const head = heads.get(pull);
    if (head === undefined) return null;
    return sorted([
      ...checks
        .filter((row) => row.d.outcome === "passed" && row.d.headSha === head)
        .map(attemptOf),
      ...approvals
        .filter(
          (row) =>
            row.binding === pull &&
            row.d.action === "approved" &&
            row.d.reviewedHeadSha === head,
        )
        .map((row) => `forge ${row.d.eventId}`),
    ]);
  };
  return {
    history: sorted([
      ...checks.map(
        (row) =>
          `check ${attemptOf(row)} at ${name(row.d.headSha)}: ${row.d.outcome}`,
      ),
      ...approvals.map(
        (row) =>
          `forge ${row.d.eventId} at ${name(row.d.reviewedHeadSha)}: ${row.d.action}`,
      ),
    ]),
    coveringCurrentHead: Object.fromEntries(
      pulls.map((pull) => [pull, covering(pull)]),
    ),
  };
}

function reviewAttemptsOf(
  { name, confirmed }: View,
  checks: Latest[],
): Projection["reviewAttempts"] {
  const reviewAttempts: Projection["reviewAttempts"] = {};
  for (const head of sorted(checks.map((row) => name(row.d.headSha)))) {
    const at = checks.filter((row) => name(row.d.headSha) === head);
    reviewAttempts[head] = {
      attempts: new Set(at.map(attemptOf)).size,
      confirmedMicros: confirmed(sorted(at.map((row) => String(row.work_id)))),
    };
  }
  return reviewAttempts;
}

function chargesOf({ db, epic, minute }: View): Projection["charges"] {
  const charges: Projection["charges"] = {};
  // Reports stay in history per reporter and revision; the charge counts once.
  for (const [id, revision, occurred, micros, reports] of db
    .query(`SELECT charge_id, revision, occurred_ms, amount_micro, (SELECT count(*) FROM observation o
        WHERE o.event_id=json_array('charge',c.provider,c.account_id,c.charge_id))
      FROM charge c WHERE binding=? ORDER BY charge_id`)
    .values(epic) as [string, number, number, number, number][])
    charges[id] = { revision, minute: minute(occurred), micros, reports };
  return charges;
}

function mergesOf({ db, name, minute }: View): Projection["merges"] {
  return latest(db, "landed")
    .sort(byOccurrence)
    .map((row) => ({
      pull: row.binding,
      minute: minute(Number(row.occurred_ms)),
      before: name(row.d.beforeSha),
      after: name(row.d.afterSha),
    }));
}

function checksAtMergeOf(
  db: Database,
  pulls: string[],
  heads: Map<string, string>,
): Projection["checksAtMerge"] {
  const landedAt = new Map(
    latest(db, "landed").map((row) => [row.binding, Number(row.occurred_ms)]),
  );
  const ci = db
    .query(`SELECT binding, json_extract(details,'$.headSha'), json_extract(details,'$.status'), observed_ms
      FROM observation WHERE source LIKE '["ci",%' ORDER BY observed_ms, revision`)
    .values() as [string, string, string, number][];
  const checksAtMerge: Projection["checksAtMerge"] = {};
  for (const pull of pulls) {
    const head = heads.get(pull);
    const at = landedAt.get(pull) ?? -1;
    // A check observation carries no transition time (occurred_ms is null),
    // so the merge is credited only with a status already observed when it
    // landed. A later observation, even of an earlier run, is not evidence
    // the merge had; the status stays null rather than borrowed.
    const seen = ci.filter(
      ([repo, sha, , observed]) =>
        pull.startsWith(`${repo}#`) && sha === head && observed <= at,
    );
    checksAtMerge[pull] = seen.at(-1)?.[2] ?? null;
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
  db: Database,
  reviewWork: string[],
  reported: Latest[],
): string[] {
  const launched = db
    .query(
      `SELECT work_id, attempt_no FROM attempt WHERE work_id IN (SELECT value FROM json_each(?))`,
    )
    .values(JSON.stringify(reviewWork)) as [string, number][];
  const results = latest(db, "result");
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

/** Reporters that disagree on an unverified claim leave the claimed sum unknown. */
function reportedUnconfirmedOf(s: Settings, reported: Latest[]): number | null {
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
  const amounts = [...claims.values()].map((set) => [...set]);
  return amounts.every((set) => set.length === 1)
    ? amounts.reduce((sum, [amount = 0]) => sum + amount, 0)
    : null;
}

function costOf({
  db,
  s,
  epic,
  confirmed,
}: View): Omit<Projection["cost"], "perDeliveredUnitMicros"> {
  const reviewWork = workOfKind(db, epic, "review");
  const reported = latest(db, "charge");
  const incompleteReports = incompleteReportsOf(db, reviewWork, reported);
  const reportedUnconfirmedMicros = reportedUnconfirmedOf(s, reported);
  const confirmedSubtotalMicros = confirmed(reviewWork);
  return {
    confirmedSubtotalMicros,
    reportedUnconfirmedMicros,
    incompleteReports,
    totalMicros:
      incompleteReports.length === 0 && reportedUnconfirmedMicros === 0
        ? confirmedSubtotalMicros
        : null,
  };
}

function acceptanceOf(
  db: Database,
  epic: string,
  current: { d: Record<string, unknown>; revision: number } | undefined,
  minute: (ms: number) => number,
) {
  const verdicts = latest(db, "result").filter(
    (row) => row.d.outcome === "completed" && row.work_id !== null,
  );
  const accepts = new Set(workOfKind(db, epic, "accept"));
  const verdict = verdicts
    .filter((row) => accepts.has(String(row.work_id)))
    .sort(byOccurrence)
    .at(-1);
  if (!verdict) return null;
  // The verdict names the evidence revision it saw; the hub's own offer
  // record says which scope revision that evidence carried.
  const [scope, revision] =
    db
      .query(`SELECT json_extract(body,'$.scope'), json_extract(body,'$.revision') FROM event_record
        WHERE p='work' AND family='offered-scope' AND entity=? AND revision=?`)
      .values(String(verdict.work_id), Number(verdict.d.evidenceRevision))[0] ??
    [];
  return {
    coversCurrentScope:
      current !== undefined &&
      scope === current.d.eventId &&
      revision === current.revision,
    minute: minute(Number(verdict.occurred_ms)),
    completedAtMs: Number(verdict.occurred_ms),
  };
}
