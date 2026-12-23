// Fold an arrival stream of version 1 messages into a fresh hub database
// built from authority.sql and inventory.sql. The schema's keys decide what
// counts: replay keys drop redeliveries, observation keys keep one row per
// source event and revision, and the charge key folds each provider charge
// once at its highest revision. Every time comes from the messages or the
// fixture's ledger; nothing reads the wall clock.
import { Database } from "bun:sqlite";
import { EVENT_FAMILIES } from "./families.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ChargeKey,
  type Ci,
  chargeKey,
  type Forge,
  foldCi,
  foldForge,
  foldResult,
  foldTracker,
  type Result,
  type Observe,
  type Tracker,
  tuple,
} from "./fold-delivery.ts";

// One empty database built from the schemas, copied for every replay.
const empty = (() => {
  const db = new Database(":memory:");
  for (const file of ["authority.sql", "inventory.sql"])
    db.exec(readFileSync(join(import.meta.dir, file), "utf8"));
  const bytes = db.serialize();
  db.close();
  return bytes;
})();

export interface Message {
  kind: string;
  v: number;
  id: string;
  payload: Record<string, unknown>;
}
export interface Arrival {
  label: string;
  at: number;
  caller: string;
  message: Message;
}

/** A check the hub requires of a merge, bound to the source that runs it. */
export interface RequiredCheck {
  sourceInstanceId: string;
  provider: string;
  checkName: string;
}

export interface Ledger {
  work: { workId: string; kind: string }[];
  attempts: {
    workId: string;
    attempt: number;
    host: string;
    leaseId: string;
    generation: number;
    grantedAtMs: number;
  }[];
  offers: {
    workId: string;
    evidenceRevision: number;
    scope: string;
    scopeRevision: number;
    criteriaDigest: string;
    requiredPulls: { forgeId: string; repo: string; prNumber: number }[];
    atMs: number;
  }[];
  verifiedCharges: (ChargeKey & { workId: string })[];
  /** Checks the hub itself requires of a merge, each bound to its source. */
  requiredChecks: RequiredCheck[];
  /** Verdicts the hub published and settled for an acceptance duty. */
  verdicts: {
    workId: string;
    evidenceRevision: number;
    disposition: string;
    settledAtMs: number;
  }[];
}

export interface Hub {
  db: Database;
  epic: string;
  refused: Set<string>;
  disputed: Set<string>;
  /** Observation identities (source, event, revision) whose content differs. */
  disputedKeys: Set<string>;
  /** Every arrival label that wrote each observation identity. */
  labels: Map<string, Set<string>>;
  apply(arrival: Arrival): void;
}

/** Open a fresh hub holding only the ledger the hub itself authored. */
export function openHub(
  ledger: Ledger,
  epic: string,
  verified: readonly (ChargeKey & { workId: string })[],
): Hub {
  const db = Database.deserialize(empty);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(`INSERT INTO instance_root VALUES (1,'replay',1,'manifest',0)`);
  const order = db.prepare(
    `INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,0,?)`,
  );
  for (const work of ledger.work)
    order.run(work.workId, epic, JSON.stringify({ kind: work.kind }));
  const attempt = db.prepare(
    `INSERT INTO attempt VALUES ('work',?,?,?,'boot',?,?,0,NULL,NULL,'{}',?)`,
  );
  for (const a of ledger.attempts)
    attempt.run(
      a.workId,
      a.attempt,
      a.host,
      a.generation,
      a.leaseId,
      a.grantedAtMs,
    );
  const offer = db.prepare(
    `INSERT INTO event_record VALUES ('work','${EVENT_FAMILIES["offered-scope"].name}',?,?,?,?,?)`,
  );
  for (const o of ledger.offers)
    offer.run(
      o.workId,
      o.evidenceRevision,
      String(o.evidenceRevision),
      o.atMs,
      JSON.stringify({
        scope: o.scope,
        revision: o.scopeRevision,
        criteriaDigest: o.criteriaDigest,
        requiredPulls: o.requiredPulls,
      }),
    );
  const verdict = db.prepare(
    `INSERT INTO event_record VALUES ('work','${EVENT_FAMILIES["published-verdict"].name}',?,?,?,?,?)`,
  );
  for (const v of ledger.verdicts)
    verdict.run(
      v.workId,
      v.evidenceRevision,
      String(v.evidenceRevision),
      v.settledAtMs,
      JSON.stringify({
        disposition: v.disposition,
        settledAtMs: v.settledAtMs,
      }),
    );
  const attributed = new Map(verified.map((c) => [chargeKey(c), c.workId]));
  const hub: Hub = {
    db,
    epic,
    refused: new Set(),
    disputed: new Set(),
    disputedKeys: new Set(),
    labels: new Map(),
    apply: (arrival) => apply(hub, attributed, arrival),
  };
  return hub;
}

const OBSERVE = `INSERT INTO observation
  (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,
   generation,host_id,run_id,parent_id,external_actor_id,details)
  VALUES ($p,$source,$event,$revision,$binding,$occurred,$observed,$coverage,$work,$attempt,
   $generation,$host,$run,$parent,$actor,$details)
  ON CONFLICT(p,source,event_id,revision) DO UPDATE SET
    observed_ms=min(observation.observed_ms,excluded.observed_ms),
    coverage=CASE WHEN 'complete' IN (observation.coverage,excluded.coverage) THEN 'complete'
      WHEN 'partial' IN (observation.coverage,excluded.coverage) THEN 'partial'
      ELSE observation.coverage END
  WHERE excluded.details=observation.details`;

interface Context {
  hub: Hub;
  attributed: ReadonlyMap<string, string>;
  label: string;
  caller: string;
  observe: Observe;
}
interface Handler {
  operation: string;
  partition(payload: Record<string, unknown>): [string, string];
  fold(context: Context, payload: Record<string, unknown>): void;
}
const observations = <T>(payload: Record<string, unknown>) =>
  payload.observations as T[];
const first = <T>(payload: Record<string, unknown>): Partial<T> =>
  observations<T>(payload)[0] ?? {};
const repoPartition = (payload: Record<string, unknown>): [string, string] => [
  `repo:${first<Ci>(payload).sourceInstanceId}:${first<Ci>(payload).repo}`,
  "repo",
];

/** Each accepted message kind: its operation, partition and fold. */
const handlers: Record<string, Handler> = {
  "tracker.observed": {
    operation: "OP-SRC-05",
    partition: (payload) => [
      `tracker:${first<Tracker>(payload).sourceInstanceId}`,
      "tracker",
    ],
    fold: ({ hub, observe }, payload) => {
      for (const o of observations<Tracker>(payload))
        foldTracker(hub.db, o, observe);
    },
  },
  "forge.observed": {
    operation: "OP-SRC-06",
    partition: repoPartition,
    fold: ({ hub, observe }, payload) => {
      for (const o of observations<Forge>(payload))
        foldForge(hub.db, o, observe);
    },
  },
  "ci.observed": {
    operation: "OP-SRC-07",
    partition: repoPartition,
    fold: ({ observe }, payload) => {
      for (const o of observations<Ci>(payload)) foldCi(o, observe);
    },
  },
  "work.result": {
    operation: "OP-HOST-07",
    partition: () => ["work", "work"],
    fold: ({ hub, attributed, label, caller, observe }, payload) =>
      foldResult(
        { ...hub, attributed },
        label,
        caller,
        payload as unknown as Result,
        observe,
      ),
  },
};

/** JSON with object keys in UTF-16 code unit order, so property order never matters. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort((left, right) => {
        if (left < right) return -1;
        if (left > right) return 1;
        return 0;
      })
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Record the replay key. A redelivery adds nothing; a changed payload under
 * the same key is refused. Returns whether the message is new.
 */
function recordReplay(
  hub: Hub,
  { label, caller, message, at }: Arrival,
  handler: Handler,
): boolean {
  const { db } = hub;
  const { operation } = handler;
  const key = String(message.payload.idempotencyKey);
  const digest = createHash("sha256")
    .update(canonical(message.payload))
    .digest("hex");
  const [partition, kind] = handler.partition(message.payload);
  db.query(`INSERT OR IGNORE INTO partition_head VALUES (?,?,0,NULL,NULL)`).run(
    partition,
    kind,
  );
  const recorded = db
    .query(`INSERT INTO replay(caller,operation,retry_key,p,payload_digest,op_id,outcome,message_id,received_ms)
      VALUES (?,?,?,?,?,?,'{}',?,?) ON CONFLICT(caller,operation,retry_key) DO NOTHING`)
    .run(
      caller,
      operation,
      key,
      partition,
      digest,
      tuple(caller, operation, key),
      message.id,
      at,
    );
  if (recorded.changes > 0) return true;
  const prior = db
    .query(
      `SELECT payload_digest, received_ms FROM replay WHERE caller=? AND operation=? AND retry_key=?`,
    )
    .get(caller, operation, key) as {
    payload_digest: string;
    received_ms: number;
  };
  if (prior.payload_digest !== digest) hub.refused.add(label);
  else if (at < prior.received_ms)
    db.query(
      `UPDATE replay SET received_ms=? WHERE caller=? AND operation=? AND retry_key=?`,
    ).run(at, caller, operation, key);
  return false;
}

const UNSET = {
  occurred: null,
  work: null,
  attempt: null,
  generation: null,
  host: null,
  run: null,
  parent: null,
  actor: null,
};

export const disputeKey = (
  p: string,
  source: string,
  event: string,
  revision: number,
) => tuple(p, source, event, revision);

/** Write one observation row; the same key with other content is disputed. */
function observer(hub: Hub, label: string): Observe {
  const insert = hub.db.query(OBSERVE);
  const kept = hub.db.query(
    `SELECT details FROM observation WHERE p=? AND source=? AND event_id=? AND revision=?`,
  );
  return (row) => {
    const details = canonical(row.details);
    const key = disputeKey(row.p, row.source, row.event, row.revision);
    const labels = hub.labels.get(key) ?? new Set<string>();
    labels.add(label);
    hub.labels.set(key, labels);
    const values = { ...UNSET, ...row, details };
    insert.run(
      Object.fromEntries(
        Object.entries(values).map(([name, value]) => [
          `$${name}`,
          value ?? null,
        ]),
      ) as Record<string, string | number | null>,
    );
    const stored = kept.get(row.p, row.source, row.event, row.revision) as {
      details: string;
    };
    // A disputed identity names every arrival that wrote it, so the
    // dispute is the same whatever order the arrivals came in.
    if (stored.details !== details) hub.disputedKeys.add(key);
    if (hub.disputedKeys.has(key))
      for (const one of labels) hub.disputed.add(`${one} ${row.event}`);
  };
}

function apply(
  hub: Hub,
  attributed: ReadonlyMap<string, string>,
  arrival: Arrival,
): void {
  const handler = handlers[arrival.message.kind];
  if (!handler) {
    hub.refused.add(arrival.label);
    return;
  }
  if (!recordReplay(hub, arrival, handler)) return;
  const { label, caller, message } = arrival;
  const observe = observer(hub, label);
  handler.fold({ hub, attributed, label, caller, observe }, message.payload);
}
