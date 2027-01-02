// Scope: what a host keeps of its effects in one private SQLite file: every
// try to make one, and the hash-chained admission journal whose
// `handoff-started` entry is the spent marker. Each change is on disk before
// its call returns, and one process at a time holds the file.
import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type EffectReconcileRequest,
  type EffectReserveRequest,
  isAppliedProof,
  isEffectReserveRequest,
  isJournalChainEntry,
  isRefusalProof,
  isRuntimeFenceProof,
  type JournalChainEntry,
} from "@jig/protocol/contract";
import {
  canonicalText,
  type JournalIdentity,
  journalGenesis,
  journalLinkDigest,
} from "@jig/protocol/effect-journal";
import { isPlace, type Place } from "./runtime.ts";

type Reported = EffectReconcileRequest["payload"];
export type AppliedProof = Extract<
  Reported,
  { resolution: "confirmed-applied" }
>["appliedProof"];
export type RefusalProof = Extract<
  Reported,
  { resolution: "definite-refusal" }
>["refusalProof"];
export type RuntimeFence = Extract<
  Extract<Reported, { resolution: "confirmed-absent" }>["absenceEvidence"],
  { kind: "runtime-fence" }
>;

/** What this host knows of one try. `handed-over` without an outcome is the
 * only step at which the effect may or may not have happened. */
export type Step =
  | "reserving"
  | "reserved"
  | "consuming"
  | "handed-over"
  | "running"
  | "applied"
  | "refused"
  | "absent"
  | "not-started"
  | "uncertain";

export type Proof = AppliedProof | RefusalProof | RuntimeFence;

export interface EffectTry {
  readonly tryId: number;
  readonly slot: string;
  readonly incarnation: string;
  readonly request: EffectReserveRequest["payload"];
  readonly reservationId: string | null;
  readonly invocationId: string | null;
  readonly step: Step;
  readonly proof: Proof | null;
  /** The proof that the launch started, kept until its exit is reported. */
  readonly started: AppliedProof | null;
  /** Why it did not start, in the hub's words or this host's. */
  readonly code: string | null;
  /** Where a launch was handed over, so that its end can be proved later. */
  readonly place: Place | null;
  /** The hub has recorded this outcome. */
  readonly reported: boolean;
}

interface Row {
  try_id: number;
  slot: string;
  incarnation: string;
  request: string;
  reservation: string | null;
  invocation: string | null;
  step: Step;
  proof: string | null;
  started: string | null;
  code: string | null;
  place: string | null;
  reported: number;
}

/** The code of an uncertain effect that the owner has decided on the hub. */
export const DECIDED = "operator-resolved";
const OPEN = `reported=0 OR step='running' OR (step='uncertain' AND code<>'${DECIDED}')`;

export class EffectJournalError extends Error {
  readonly code: "held" | "damaged" | "out-of-order";
  constructor(code: EffectJournalError["code"], message: string) {
    super(message);
    this.name = "EffectJournalError";
    this.code = code;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS effect_try (
  try_id INTEGER PRIMARY KEY, work_id TEXT NOT NULL, attempt INTEGER NOT NULL, slot TEXT NOT NULL,
  incarnation TEXT NOT NULL, request TEXT NOT NULL, reservation TEXT UNIQUE, invocation TEXT UNIQUE,
  step TEXT NOT NULL, proof TEXT, started TEXT, code TEXT, place TEXT, reported INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS tries_of ON effect_try(work_id,attempt,slot,try_id);
CREATE INDEX IF NOT EXISTS open_tries ON effect_try(try_id) WHERE ${OPEN};
CREATE TABLE IF NOT EXISTS entry (
  incarnation TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
  invocation TEXT NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY(incarnation,seq), UNIQUE(invocation,kind)
) STRICT;
-- An invocation is handed over or burned, never both.
CREATE UNIQUE INDEX IF NOT EXISTS one_end ON entry(invocation) WHERE kind<>'consume-pending';`;

/** This program is the file's only writer, so a misfit is damage. */
function stored<T>(
  text: string,
  fits: (value: unknown) => value is T,
  what: string,
): T {
  const value: unknown = JSON.parse(text);
  if (!fits(value))
    throw new EffectJournalError("damaged", `The stored ${what} is not one`);
  return value;
}

const isProof = (value: unknown): value is Proof =>
  isAppliedProof(value) || isRefusalProof(value) || isRuntimeFenceProof(value);

const isReservation = (
  payload: unknown,
): payload is EffectReserveRequest["payload"] =>
  isEffectReserveRequest({ kind: "effect.reserve", v: 1, id: "id", payload });

const link = (text: string) => stored(text, isJournalChainEntry, "link");

const decode = (row: Row): EffectTry => ({
  tryId: row.try_id,
  slot: row.slot,
  incarnation: row.incarnation,
  request: stored(row.request, isReservation, "request"),
  reservationId: row.reservation,
  invocationId: row.invocation,
  step: row.step,
  proof: row.proof === null ? null : stored(row.proof, isProof, "proof"),
  started:
    row.started === null ? null : stored(row.started, isAppliedProof, "start"),
  code: row.code,
  place: row.place === null ? null : stored(row.place, isPlace, "place"),
  reported: row.reported === 1,
});

/** The count of hand-overs, kept apart from the journal it guards. A journal
 * put back from a copy holds fewer, and then proves nothing. */
function rollbackGuard(path: string) {
  const read = (): number | undefined => {
    try {
      const text = readFileSync(path, "utf8");
      const value = Number(text);
      // An empty file would read as none.
      return /^\d+\s*$/.test(text) && Number.isSafeInteger(value)
        ? value
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  return {
    read,
    write(count: number) {
      const next = `${path}.next`;
      const file = openSync(next, "w", 0o600);
      try {
        writeFileSync(file, String(count));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(next, path);
      const folder = openSync(dirname(path), "r");
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    },
  };
}

/** An effect whose end is not settled, in the few words a list needs. */
export interface OpenEffect {
  readonly work: string;
  readonly attempt: number;
  readonly slot: string;
  readonly step: string;
}

/** The effects of the journal at `path` that are not settled, for a caller that
 * holds the host's lock. It makes no journal, and one that is gone although
 * effects were handed over is damaged. */
export function openEffectsOf(path: string, guardPath: string): OpenEffect[] {
  const guard = rollbackGuard(guardPath).read();
  const count = guard ?? 0;
  if (!existsSync(path)) {
    if (guard === undefined && existsSync(guardPath))
      throw new EffectJournalError(
        "damaged",
        "The count of hand-overs cannot be read",
      );
    if (count === 0) return [];
    throw new EffectJournalError(
      "damaged",
      "The effect journal is gone, but its count of hand-overs is not",
    );
  }
  // Written to only when an earlier process was killed in a transaction, which
  // SQLite then takes back.
  using db = new Database(path, { readwrite: true, create: false });
  const tables = db
    .query(
      "SELECT name FROM sqlite_master WHERE name IN ('effect_try','entry')",
    )
    .all().length;
  if (tables === 0 && count === 0) return [];
  const handedOver = db
    .query<{ count: number }, []>(
      "SELECT count(*) AS count FROM entry WHERE kind='handoff-started'",
    )
    .get();
  // As at the dispatcher's start, which refuses such a journal too.
  if (guard === undefined && (handedOver?.count ?? 0) > 0)
    throw new EffectJournalError(
      "damaged",
      "The count of hand-overs is gone or cannot be read, but its effect journal is not",
    );
  if ((handedOver?.count ?? 0) < count)
    throw new EffectJournalError(
      "damaged",
      "The effect journal lost effects that were handed over",
    );
  return db
    .query<OpenEffect, []>(
      `SELECT work_id AS work, attempt, slot, step FROM effect_try
       WHERE ${OPEN} OR (step='uncertain' AND code IS NULL) ORDER BY try_id`,
    )
    .all();
}

/** Open the journal at `path`. `guardPath` is where its count of hand-overs
 * lives; keep it out of whatever restores or cleans the journal's folder. */
export function openEffectJournal(
  path: string,
  guardPath: string,
  identity: Omit<JournalIdentity, "incarnation">,
) {
  for (const folder of [dirname(path), dirname(guardPath)])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  const guard = rollbackGuard(guardPath);
  const fresh = !existsSync(path);
  if (fresh && guard.read() !== undefined)
    throw new EffectJournalError(
      "damaged",
      "The effect journal is gone, but its count of hand-overs is not",
    );
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout=0");
    db.run("PRAGMA locking_mode=EXCLUSIVE");
    db.run("PRAGMA synchronous=FULL");
    db.run("BEGIN EXCLUSIVE");
    db.run(SCHEMA);
    db.run("COMMIT");
    chmodSync(path, 0o600);
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY"))
      throw new EffectJournalError(
        "held",
        "Another process holds the effect journal",
      );
    throw error;
  }

  const atomically = <T>(change: () => T): T => db.transaction(change)();

  function handedOver(): number {
    return (
      db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM entry WHERE kind='handoff-started'",
        )
        .get()?.count ?? 0
    );
  }
  if (guard.read() === undefined) {
    if (handedOver() > 0)
      throw new EffectJournalError(
        "damaged",
        "The count of hand-overs is gone, but its effect journal is not",
      );
    guard.write(0);
  }

  const intact = () =>
    (guard.read() ?? Number.POSITIVE_INFINITY) <= handedOver();

  /** A journal that lost a hand-over makes no new effect. Counting on from it
   * would also lower the guard, and so hide the loss. */
  function checkIntact() {
    if (!intact())
      throw new EffectJournalError(
        "damaged",
        "The effect journal holds fewer hand-overs than this host counted",
      );
  }

  function links(incarnation: string, after = 0): JournalChainEntry[] {
    return db
      .query<{ body: string }, [string, number]>(
        "SELECT body FROM entry WHERE incarnation=? AND seq>? ORDER BY seq",
      )
      .all(incarnation, after)
      .map(({ body }) => link(body));
  }

  function tip(incarnation: string) {
    const row = db
      .query<{ body: string }, [string]>(
        "SELECT body FROM entry WHERE incarnation=? ORDER BY seq DESC LIMIT 1",
      )
      .get(incarnation);
    if (!row)
      return { seq: 0, digest: journalGenesis({ ...identity, incarnation }) };
    const { seq, entryDigest } = link(row.body);
    return { seq, digest: entryDigest };
  }

  function append(
    incarnation: string,
    entryKind: JournalChainEntry["entryKind"],
    reservationId: string,
    invocationId: string,
    recordedAtMs: number,
  ) {
    const { seq, digest } = tip(incarnation);
    const fields = {
      seq: seq + 1,
      prevDigest: digest,
      entryKind,
      reservationId,
      invocationId,
      recordedAtMs,
    };
    db.query("INSERT INTO entry VALUES (?,?,?,?,?)").run(
      incarnation,
      fields.seq,
      canonicalText({ ...fields, entryDigest: journalLinkDigest(fields) }),
      invocationId,
      entryKind,
    );
  }

  function find(tryId: number): EffectTry {
    const row = db
      .query<Row, [number]>("SELECT * FROM effect_try WHERE try_id=?")
      .get(tryId);
    if (!row)
      throw new EffectJournalError("damaged", "An effect try is missing");
    return decode(row);
  }

  /** Move a try on, only from the step it is known to be at. */
  function move(
    from: EffectTry,
    to: Step,
    changes: {
      readonly reservation?: string;
      readonly invocation?: string;
      readonly proof?: Proof;
      readonly started?: AppliedProof;
      readonly code?: string;
      readonly place?: Place;
    } = {},
  ): EffectTry {
    const { proof, started, place } = changes;
    const moved = db
      .query(
        `UPDATE effect_try SET step=?,reservation=coalesce(?,reservation),invocation=coalesce(?,invocation),
          proof=coalesce(?,proof),started=coalesce(?,started),code=coalesce(?,code),place=coalesce(?,place),reported=0 WHERE try_id=? AND step=?`,
      )
      .run(
        to,
        changes.reservation ?? null,
        changes.invocation ?? null,
        proof ? canonicalText(proof) : null,
        started ? canonicalText(started) : null,
        changes.code ?? null,
        place ? canonicalText(place) : null,
        from.tryId,
        from.step,
      );
    if (moved.changes !== 1)
      throw new EffectJournalError(
        "out-of-order",
        `The effect is no longer ${from.step}`,
      );
    return find(from.tryId);
  }

  function started(effect: EffectTry) {
    const { reservationId, invocationId } = effect;
    if (!reservationId || !invocationId)
      throw new EffectJournalError("out-of-order", "Nothing was consumed");
    return { reservationId, invocationId };
  }

  return {
    move,
    links,
    tip,
    tries(workId: string, attempt: number, slot?: string): EffectTry[] {
      return db
        .query<Row, [string, number, string | null]>(
          "SELECT * FROM effect_try WHERE work_id=?1 AND attempt=?2 AND (?3 IS NULL OR slot=?3) ORDER BY try_id",
        )
        .all(workId, attempt, slot ?? null)
        .map(decode);
    },
    /** Every effect whose end the hub does not know yet, oldest first. */
    unsettled: (): EffectTry[] =>
      db
        .query<Row, []>(
          `SELECT * FROM effect_try WHERE ${OPEN} ORDER BY try_id`,
        )
        .all()
        .map(decode),
    /** Write down what will be asked for, before the hub is asked. */
    begin(
      slot: string,
      incarnation: string,
      request: EffectReserveRequest["payload"],
    ): EffectTry {
      checkIntact();
      const { lastInsertRowid } = db
        .query(
          "INSERT INTO effect_try(work_id,attempt,slot,incarnation,request,step) VALUES (?,?,?,?,?,'reserving')",
        )
        .run(
          request.workId,
          request.attempt,
          slot,
          incarnation,
          canonicalText(request),
        );
      return find(Number(lastInsertRowid));
    },
    /** Forget a try that never got a reservation, so an outage uses none up. */
    drop(effect: EffectTry) {
      db.query(
        "DELETE FROM effect_try WHERE try_id=? AND reservation IS NULL",
      ).run(effect.tryId);
    },
    reported(effect: EffectTry): EffectTry {
      db.query(
        "UPDATE effect_try SET reported=1 WHERE try_id=? AND step=?",
      ).run(effect.tryId, effect.step);
      return find(effect.tryId);
    },
    /** Name the one invocation that may consume this reservation. */
    pending(effect: EffectTry, invocation: string, atMs: number): EffectTry {
      return atomically(() => {
        const next = move(effect, "consuming", { invocation });
        const { reservationId, invocationId } = started(next);
        append(
          next.incarnation,
          "consume-pending",
          reservationId,
          invocationId,
          atMs,
        );
        return next;
      });
    },
    /** The spent marker. Once this returns, the effect may have happened, and
     * nothing in this file can ever hand it over again. */
    spend(effect: EffectTry, atMs: number, place?: Place): EffectTry {
      checkIntact();
      const spent = atomically(() => {
        const next = move(effect, "handed-over", place ? { place } : {});
        const { reservationId, invocationId } = started(next);
        append(
          next.incarnation,
          "handoff-started",
          reservationId,
          invocationId,
          atMs,
        );
        return next;
      });
      guard.write(handedOver());
      return spent;
    },
    /** Give up an invocation that was never handed over, for good. */
    burn(effect: EffectTry, atMs: number, code: string): EffectTry {
      return atomically(() => {
        const next = move(effect, "not-started", { code });
        const { reservationId, invocationId } = started(next);
        append(
          next.incarnation,
          "burned-unused",
          reservationId,
          invocationId,
          atMs,
        );
        return next;
      });
    },
    /** Whether the journal still holds every hand-over this host counted. */
    intact,
    [Symbol.dispose]: () => db.close(),
  };
}

export type EffectJournal = ReturnType<typeof openEffectJournal>;
