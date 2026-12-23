/**
 * What every attempt of a replay may cost, and did, kept on disk so that a
 * crash neither loses a charge nor repeats a request
 * ([ADR-0021](../../docs/adr/ADR-0021-outbound-calls-are-governed.md)).
 *
 * The store is this host's own, `procedures/attempts.sqlite` under the Jig
 * home, with one row for each attempt of one arm of one case. An attempt is
 * made once: while a row for it stands in any state but `released`, no other
 * is admitted, so a resumed run never asks twice.
 *
 * ```text
 * prepared -> reserved -> sending -> settled    the charge is known
 *                               \-> unknown     it is not; the whole reservation stays held
 * any of the three -> released                  nothing left this host
 * ```
 *
 * - **Reserved before sending.** One transaction refuses an attempt that was
 *   already made, one beside another that is still live, and one that could
 *   take the procedure over its ceiling, counting what is settled, open and
 *   unresolved. The same launch then holds the same amount in the machine's
 *   shared budget, under the account's daily cap. `sending` is on disk before
 *   the first byte leaves; a write that did not land refuses the send.
 * - **Charged whatever comes back.** A request that left is settled at the
 *   usage the provider reported, or keeps its whole reservation as `unknown`
 *   until `reconcile`. Only a request known not to have left is `released`. A
 *   failed attempt is charged and counted like any other.
 * - **Recovered, never repeated.** `recover` ends the attempts of processes
 *   that died: one that had not begun to send gives its reservation back, one
 *   that had stays unresolved, and a check in progress counts as the first
 *   attempt. A shared reservation that could not be closed is closed by a
 *   later call; `held` marks it until then.
 *
 * The bound is on tokens, which no host can count before it sends. A token
 * covers at least one byte, so a request has at most as many input tokens as
 * its body has UTF-8 bytes, its envelope included. That is stricter than the
 * pilot's limit in tokens: a body is refused on its bytes although it might
 * have held fewer tokens.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { join } from "node:path";
import { jigHome } from "../../plugin/shared/config-layers.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  ownIdentity,
} from "../../plugin/shared/liveness.ts";
import { log } from "../../plugin/shared/log.ts";
import {
  attempt,
  Defect,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import {
  daySpend,
  givePassBack,
  launchPass,
  reconcilePass,
  type Reservation,
  reservePass,
  settleOpenReservation,
  settlePass,
} from "../../packages/harness/src/shared/outbound/provider-budget.ts";
import {
  reconcilePassLedger,
  recordPassLedger,
} from "../../packages/harness/src/shared/outbound/provider-cost.ts";
import { capDay } from "../../packages/harness/src/shared/outbound/provider-money.ts";
import {
  inTransaction,
  type Migration,
  openDatabase,
} from "../../plugin/shared/records/db.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import type { IncompleteReason } from "./contract.ts";
import { truncateLog } from "./database-log.ts";
import { type JudgeRoute, type Limits, filePlaceProblem } from "./grants.ts";

/** One case of one procedure in one study. */
export interface CaseKey {
  study: string;
  instance: string;
  case: string;
}

export type Arm = "check" | "judge";

export type AttemptState =
  | "prepared"
  | "reserved"
  | "sending"
  | "settled"
  | "unknown"
  | "released";

/** Why an attempt was not admitted. */
export type BeginCode =
  /** The case's first attempt in this arm was made. */
  | "already-attempted"
  /** Another attempt is live, here or in another process. */
  | "busy"
  /** Its worst case does not fit the procedure's ceiling or the account's day. */
  | "unaffordable"
  /** The store could not be read or written. */
  | "unrecorded";

/** A validated response as it was first frozen. */
export interface FrozenResponse {
  text: string;
  digest: string;
  redactions: number;
}

/** An attempt as a run or a report reads it. */
export interface Attempt {
  launch: string;
  state: AttemptState;
  manifest: string;
  reservedMicros: number;
  /** What it cost; `null` while that is not known, and for a check. */
  chargedMicros: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Why it has no usable response; `interrupted` when its process died; `null` when it has one. */
  reason: IncompleteReason | typeof INTERRUPTED | null;
  response: FrozenResponse | null;
  /** SHA-256 of the frozen response text; kept after the text is erased, and `null` when there was none. */
  responseDigest: string | null;
  /** When it was recorded and when it ended, in milliseconds; `null` while it has not. */
  startedMs: number;
  endedMs: number | null;
}

/** The tokens a provider reported for one request. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

/** What a judge costs: nothing, a known amount, a reservation nobody may spend until the provider's usage is known, or what a store that cannot be read does not say. */
export type Charge =
  | { state: "none" }
  | { state: "settled"; micros: number }
  | { state: "unresolved"; reservedMicros: number }
  | { state: "unread" };

/** What one judge request is charged to, and the most it can cost. */
export interface JudgeCharge {
  repository: string;
  route: JudgeRoute;
  limits: Limits;
  worstMicros: number;
}

export interface Attempts {
  readonly db: Database;
  /** Where the store's database lives, for its write-ahead log. */
  readonly path: string;
}

/** The reason of an attempt whose process died before it ended. */
export const INTERRUPTED = "interrupted";

/** The name the shared budget, the ledger and its callers know these requests by. */
const STAGE = "procedure";

/** A price is per million tokens. */
const PRICED_TOKENS = 1_000_000;

const MIGRATIONS: readonly Migration[] = [
  {
    additive: false,
    sql: `
CREATE TABLE attempt (
  launch TEXT PRIMARY KEY,
  study TEXT NOT NULL,
  instance TEXT NOT NULL,
  case_id TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('check', 'judge')),
  manifest TEXT NOT NULL,
  owner TEXT NOT NULL,
  state TEXT NOT NULL CHECK
    (state IN ('prepared', 'reserved', 'sending', 'settled', 'unknown', 'released')),
  repository TEXT,
  account TEXT,
  provider TEXT,
  model TEXT,
  zone TEXT,
  input_price INTEGER,
  output_price INTEGER,
  reserved INTEGER NOT NULL,
  held INTEGER NOT NULL,
  charged INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reason TEXT,
  response TEXT,
  response_digest TEXT,
  redactions INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX attempt_once ON attempt (study, instance, case_id, arm)
  WHERE state <> 'released';
CREATE INDEX attempt_open ON attempt (state, held);`,
  },
  {
    additive: false,
    sql: `
ALTER TABLE attempt ADD COLUMN selection TEXT;
DROP INDEX attempt_once;
CREATE UNIQUE INDEX attempt_once ON attempt (study, instance, case_id, arm, selection)
  WHERE state <> 'released';`,
  },
  {
    // Set by `reconcile` alone: the shared writes still owed correct an
    // unknown charge rather than count a settled one.
    additive: true,
    sql: "ALTER TABLE attempt ADD COLUMN reconciled INTEGER NOT NULL DEFAULT 0;",
  },
];

interface Row {
  launch: string;
  study: string;
  instance: string;
  case_id: string;
  arm: Arm;
  manifest: string;
  selection: string | null;
  owner: string;
  state: AttemptState;
  repository: string;
  account: string;
  provider: string;
  model: string;
  zone: string;
  input_price: number;
  output_price: number;
  reserved: number;
  held: number;
  charged: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reason: Attempt["reason"];
  response: string | null;
  response_digest: string | null;
  redactions: number | null;
  started_at: number;
  ended_at: number | null;
  /** 1 once `reconcile` replaced an unknown charge with a known one. */
  reconciled: number;
}

const LIVE = "state IN ('prepared', 'reserved', 'sending')";

/** Open the store, created private to this user. It may not lie in a Git working tree. */
export function openAttempts(
  path: string = join(jigHome(), "procedures", "attempts.sqlite"),
): Outcome<Attempts, "unrecorded"> {
  const problem = filePlaceProblem(path);
  if (problem !== null) return failed("unrecorded", `${path} ${problem}`);
  const opened = openDatabase({ path, migrations: MIGRATIONS });
  if (!opened.ok) return failed("unrecorded", opened.failure.reason);
  // A commit that says "sending" must outlive the machine's power, not only this process.
  opened.value.run("PRAGMA synchronous = FULL");
  // Erased response text must not survive in the free space of a rewritten page.
  const overwriting = attempt(
    "unrecorded",
    "the attempt store cannot overwrite what it erases",
    () => void opened.value.run("PRAGMA secure_delete = ON"),
  );
  if (!overwriting.ok) return overwriting;
  return ok({ db: opened.value, path });
}

function attemptOf(row: Row): Attempt {
  return {
    launch: row.launch,
    state: row.state,
    manifest: row.manifest,
    reservedMicros: row.reserved,
    chargedMicros: row.charged,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reason: row.reason,
    response:
      row.response === null
        ? null
        : {
            text: row.response,
            digest: row.response_digest ?? "",
            redactions: row.redactions ?? 0,
          },
    responseDigest: row.response_digest,
    startedMs: row.started_at,
    endedMs: row.ended_at,
  };
}

/** The attempt made for `key` in `arm`; `null` when none was, or it never left this host. */
export function findAttempt(
  store: Attempts,
  key: CaseKey,
  arm: Arm,
  selection?: string,
): Attempt | null {
  const row = store.db
    .query(
      `SELECT * FROM attempt WHERE study = ? AND instance = ? AND case_id = ? AND arm = ? AND state <> 'released'${selection === undefined ? "" : " AND (selection = ? OR selection IS NULL) ORDER BY selection IS NULL"}`,
    )
    .get(
      key.study,
      key.instance,
      key.case,
      arm,
      ...(selection === undefined ? [] : [selection]),
    ) as Row | null;
  return row === null ? null : attemptOf(row);
}

/**
 * Erase the frozen response text of every ended attempt of the study `token`,
 * keeping what deduplicates and accounts for them: the rows, their digests,
 * charges, tokens, times and states stay. Call it once the study's responses
 * are settled in the findings store, since it is from there a later step
 * takes them. The write-ahead log is then checkpointed and truncated, so no
 * older page image keeps the text; `walTruncated` is false when another
 * connection kept the log from shrinking. How many responses were erased.
 */
export function eraseResponses(
  store: Attempts,
  token: string,
): Outcome<{ erased: number; walTruncated: boolean }, "unrecorded"> {
  const erased = attempt("unrecorded", "the responses were not erased", () =>
    store.db
      .query(
        "UPDATE attempt SET response = NULL, redactions = NULL WHERE study = ? AND ended_at IS NOT NULL AND response IS NOT NULL",
      )
      .run(token),
  );
  if (!erased.ok) return erased;
  const truncated = attempt(
    "unrecorded",
    "the responses were erased but the log may still hold them",
    () => truncateLog(store.db, store.path),
  );
  if (!truncated.ok) return truncated;
  return ok({ erased: erased.value.changes, walTruncated: truncated.value });
}

/** What `read` answers; `null`, with the error logged, when the store could not be read. */
function readOrNull<T>(what: string, read: () => T): T | null {
  const answer = attempt("unrecorded", what, read);
  if (answer.ok) return answer.value;
  swallow(answer.failure.cause, what);
  return null;
}

/** What the case's judge has cost so far, or may have, whichever run asked it. */
export function chargeFor(
  store: Attempts,
  key: CaseKey,
  manifest?: string,
): Charge {
  const read = readOrNull("a judge's charge could not be read", () => ({
    made: findAttempt(store, key, "judge", manifest),
  }));
  if (read === null) return { state: "unread" };
  const { made } = read;
  if (made === null) return { state: "none" };
  return made.chargedMicros === null
    ? { state: "unresolved", reservedMicros: made.reservedMicros }
    : { state: "settled", micros: made.chargedMicros };
}

/** Everything the procedure's ceiling counts in one study: charges, open reservations and unresolved ones. */
export function procedureMicros(
  store: Attempts,
  key: Pick<CaseKey, "study" | "instance">,
): number {
  const row = store.db
    .query(
      `SELECT COALESCE(SUM(CASE state
         WHEN 'released' THEN 0
         WHEN 'settled' THEN COALESCE(charged, 0)
         ELSE reserved END), 0) AS micros
       FROM attempt WHERE study = ? AND instance = ?`,
    )
    .get(key.study, key.instance) as { micros: number };
  return row.micros;
}

/** What `tokens` cost at `price`, in micro-dollars, never rounded down; not a safe integer when it cannot be counted. */
function side(tokens: number, price: number): number {
  const exact = tokens * price;
  const over = exact % PRICED_TOKENS;
  return Number.isSafeInteger(exact)
    ? (exact - over) / PRICED_TOKENS + (over === 0 ? 0 : 1)
    : Number.NaN;
}

/** The charge for `usage`, each side rounded up to a whole micro-dollar; `null` when it cannot be counted. */
function chargeMicros(usage: Usage, price: JudgeRoute["price"]): number | null {
  const micros =
    side(usage.inputTokens, price.input) +
    side(usage.outputTokens, price.output);
  return Number.isSafeInteger(micros) ? micros : null;
}

/** The most a request of `bytes` can cost: each byte an input token, and everything it may generate. */
export function worstCharge(
  bytes: number,
  route: Pick<JudgeRoute, "price" | "cap">,
  limits: Limits,
): Outcome<number, "too-large" | "unaffordable"> {
  if (bytes > limits.inputTokens)
    return failed(
      "too-large",
      `the request is ${bytes} bytes, and at a token for each it could pass the limit of ${limits.inputTokens} input tokens`,
    );
  const micros = chargeMicros(
    { inputTokens: bytes, outputTokens: limits.outputTokens },
    route.price,
  );
  if (micros === null)
    return failed("unaffordable", "the worst case is too large to count");
  return route.cap.perRun !== null && micros > route.cap.perRun
    ? failed(
        "unaffordable",
        `the worst case of ${micros} micro-dollars is over the account's cap of ${route.cap.perRun} for one launch`,
      )
    : ok(micros);
}

/** Run one write; whether it changed exactly the one row it names. A write that fails changed nothing, and the log says which of the two it was. */
function changed(
  store: Attempts,
  sql: string,
  ...values: SQLQueryBindings[]
): boolean {
  const written = attempt("unrecorded", "the attempt was not recorded", () =>
    store.db.query(sql).run(...values),
  );
  if (!written.ok) {
    swallow(written.failure.cause, "an attempt's record could not be written");
    return false;
  }
  if (written.value.changes === 1) return true;
  log.debug("no attempt was in the state a write to its record asks for");
  return false;
}

interface Admission {
  key: CaseKey;
  manifest: string;
  selection: string | undefined;
  limits: Limits;
  /** What a judge attempt is charged to; `null` for a check, which costs nothing. */
  charge: JudgeCharge | null;
}

/** Why the attempt may not begin, read inside the transaction that would write it; `null` when it may. */
function refusal(
  store: Attempts,
  { key, selection, limits, charge }: Admission,
): Outcome<never, BeginCode> | null {
  const arm: Arm = charge === null ? "check" : "judge";
  if (findAttempt(store, key, arm, selection) !== null)
    return failed(
      "already-attempted",
      `the ${arm} of ${key.case} was already attempted, and only the first attempt counts`,
    );
  const { live } = store.db
    .query(`SELECT COUNT(*) AS live FROM attempt WHERE ${LIVE}`)
    .get() as { live: number };
  if (live >= limits.concurrent)
    return failed(
      "busy",
      "another attempt is live, and the study runs serially",
    );
  const total = procedureMicros(store, key) + (charge?.worstMicros ?? 0);
  return total > limits.procedureMicros
    ? failed(
        "unaffordable",
        `the procedure could reach ${total} micro-dollars, over its ceiling of ${limits.procedureMicros}`,
      )
    : null;
}

/** The columns that say what an attempt is charged to; a check is charged to nothing. */
function chargeColumns(charge: JudgeCharge | null): SQLQueryBindings[] {
  if (charge === null) return [null, null, null, null, null, null, null, 0, 0];
  const { repository, route, worstMicros } = charge;
  return [
    repository.toLowerCase(),
    route.identity,
    route.provider,
    route.model,
    route.cap.zone,
    route.price.input,
    route.price.output,
    worstMicros,
    1,
  ];
}

function insert(store: Attempts, launch: string, ask: Admission): void {
  const { key, charge } = ask;
  store.db
    .query(
      `INSERT INTO attempt
       (launch, study, instance, case_id, arm, manifest, selection, owner, state, repository, account, provider, model, zone,
        input_price, output_price, reserved, held, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      launch,
      key.study,
      key.instance,
      key.case,
      charge === null ? "check" : "judge",
      ask.manifest,
      ask.selection ?? null,
      encodeIdentity(ownIdentity()),
      // A check sends nothing: from its first moment it is the attempt in progress.
      charge === null ? "sending" : "prepared",
      ...chargeColumns(charge),
      currentMs(),
    );
}

/** Write the attempt, or say why it may not begin; every rule is read in the transaction that writes it. */
function admit(store: Attempts, ask: Admission): Outcome<string, BeginCode> {
  const launch = `${STAGE}:${crypto.randomUUID()}`;
  const written = attempt("unrecorded", "the attempt was not recorded", () =>
    inTransaction(store.db, () => {
      const refused = refusal(store, ask);
      if (refused === null) insert(store, launch, ask);
      return refused;
    }),
  );
  if (!written.ok) return written;
  return written.value ?? ok(launch);
}

/** Record that the case's check begins; its launch id. */
export function beginCheck(
  store: Attempts,
  key: CaseKey,
  manifest: string,
  limits: Limits,
  selection?: string,
): Outcome<string, BeginCode> {
  return admit(store, { key, manifest, selection, limits, charge: null });
}

/** What the shared budget keeps of a judge attempt. */
function reservationOf(row: Row): Omit<Reservation, "at" | "zone"> {
  return {
    launch: row.launch,
    account: row.account,
    provider: row.provider,
    stage: STAGE,
    item: `${row.instance}/${row.case_id}`,
    repository: row.repository,
    reservedMicros: row.reserved,
  };
}

/** The rows `where` picks; `null` when the store could not be read. */
function rowsWhere(
  store: Attempts,
  where: string,
  ...values: SQLQueryBindings[]
): Row[] | null {
  return readOrNull(
    "the attempts could not be read",
    () =>
      store.db
        .query(`SELECT * FROM attempt WHERE ${where}`)
        .all(...values) as Row[],
  );
}

/** The launch's row; `null` when the store could not be read. */
function rowOf(store: Attempts, launch: string): Row | null {
  const rows = rowsWhere(store, "launch = ?", launch);
  if (rows === null) return null;
  const [row] = rows;
  if (row === undefined)
    throw new Defect(`no attempt has the launch ${launch}`);
  return row;
}

/** Hold the judge request's worst case in the procedure's total and in the account's day; its launch id. */
export function reserveJudge(
  store: Attempts,
  key: CaseKey,
  manifest: string,
  charge: JudgeCharge,
  selection?: string,
): Outcome<string, BeginCode> {
  const admitted = admit(store, {
    key,
    manifest,
    selection,
    limits: charge.limits,
    charge,
  });
  if (!admitted.ok) return admitted;
  const row = rowOf(store, admitted.value);
  if (row === null) {
    releaseAttempt(store, admitted.value, "unaffordable");
    return failed(
      "unrecorded",
      "the attempt could not be read back, so nothing was reserved or sent",
    );
  }
  const held = reservePass({
    ...reservationOf(row),
    zone: row.zone,
    at: row.started_at,
    capMicros: charge.route.cap.daily,
  });
  const recorded =
    held &&
    changed(
      store,
      "UPDATE attempt SET state = 'reserved' WHERE launch = ? AND state = 'prepared'",
      row.launch,
    );
  if (recorded) return admitted;
  releaseAttempt(store, row.launch, "unaffordable");
  return failed(
    "unaffordable",
    held
      ? "the reservation could not be recorded, so nothing was sent"
      : `the worst case of ${row.reserved} micro-dollars does not fit what is left of the account's day, or the shared budget could not be written`,
  );
}

/** Commit that the request is about to leave; a caller answered `false` sends nothing. */
export function markSending(store: Attempts, launch: string): boolean {
  return changed(
    store,
    "UPDATE attempt SET state = 'sending' WHERE launch = ? AND state = 'reserved'",
    launch,
  );
}

/** Whether the shared budget no longer holds the launch. Giving back answers nothing, so the effect is read, and a record that does not read has given nothing back. */
function givenBack(row: Row): boolean {
  givePassBack(row.launch);
  const day = daySpend(row.account, capDay(row.started_at, row.zone));
  return !day.unavailable && launchPass(row.launch) === null;
}

/** Close what the shared budget holds for an ended attempt, and count or correct the attempt in the cost ledger once. */
function closed(row: Row): boolean {
  if (row.state === "released") return givenBack(row);
  const at = row.ended_at ?? row.started_at;
  // Only a reconciled attempt corrects what an unknown charge left behind; a
  // charge known from the start is counted once, however often it is retried.
  if (row.charged !== null && row.reconciled === 1) {
    const settled = reconcilePass(
      {
        launch: row.launch,
        costMicros: row.charged,
        source: "priced",
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        zone: row.zone,
        at,
        keepDay: row.reason === INTERRUPTED,
      },
      reservationOf(row),
    );
    return (
      settled &&
      reconcilePassLedger({
        launch: row.launch,
        provider: row.provider,
        identity: row.account,
        action: STAGE,
        repository: row.repository,
        cost: { costMicros: row.charged, source: "priced", estimated: true },
        durationMs: Math.max(0, at - row.started_at),
        at,
        caller: STAGE,
      })
    );
  }
  const known = row.charged !== null;
  const source = known ? "priced" : "unknown";
  const settled =
    row.reason === INTERRUPTED
      ? // What a dead process may have spent counts on the day it reserved it.
        settleOpenReservation(row.launch, at)
      : settlePass(
          {
            launch: row.launch,
            costMicros: row.charged,
            source,
            model: row.model,
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            zone: row.zone,
            at,
          },
          reservationOf(row),
        );
  return (
    settled &&
    recordPassLedger({
      launch: row.launch,
      provider: row.provider,
      identity: row.account,
      action: STAGE,
      repository: row.repository,
      cost: { costMicros: row.charged, source, estimated: known },
      durationMs: Math.max(0, at - row.started_at),
      at,
      caller: STAGE,
    })
  );
}

/**
 * Close the attempt's shared reservation and remember it; whether both were
 * done. One that does not close stays marked, for `closeReservations`. The
 * marker clears only while the row still holds the state and charge that were
 * closed: a concurrent `reconcile` may have replaced them, and the correction
 * it recorded is what a later closure must finish.
 */
function closeHeld(store: Attempts, row: Row): boolean {
  return (
    closed(row) &&
    changed(
      store,
      "UPDATE attempt SET held = 0 WHERE launch = ? AND held = 1 AND state = ? AND charged IS ?",
      row.launch,
      row.state,
      row.charged,
    )
  );
}

/** The same for the launch that has just ended. */
function closeEnded(store: Attempts, launch: string): void {
  const row = rowOf(store, launch);
  if (row?.held === 1) closeHeld(store, row);
}

/**
 * Close the shared reservations and write the ledger rows of ended attempts
 * that an earlier try could not; how many are still open, for a later call,
 * or `null` when the store could not be read. An attempt of this process whose
 * end could not be recorded is one of them: only a later process ends it, as
 * one its owner left behind.
 */
export function closeReservations(store: Attempts): number | null {
  const open = rowsWhere(store, `held = 1 AND NOT ${LIVE}`);
  const left = rowsWhere(store, `held = 1 AND ${LIVE}`);
  if (open === null || left === null) return null;
  const here = encodeIdentity(ownIdentity());
  return (
    open.filter((row) => !closeHeld(store, row)).length +
    left.filter((row) => row.owner === here).length
  );
}

/**
 * End an attempt of which nothing left this host, or a check that did not
 * start, and give a reservation back. From `sending` only the transport's own word that the request never
 * left allows it.
 */
export function releaseAttempt(
  store: Attempts,
  launch: string,
  reason: IncompleteReason,
): boolean {
  const released = changed(
    store,
    `UPDATE attempt SET state = 'released', reason = ?, ended_at = ?
     WHERE launch = ? AND ${LIVE}`,
    reason,
    currentMs(),
    launch,
  );
  if (released) closeEnded(store, launch);
  return released;
}

/** Whether the provider's numbers are token counts. */
const counted = (usage: Usage): boolean =>
  [usage.inputTokens, usage.outputTokens].every(
    (tokens) => Number.isSafeInteger(tokens) && tokens >= 0,
  );

/** The charge of `row`'s usage at the price it was reserved at; `null` when there is no usage to price. */
function chargeOf(row: Row, usage: Usage | null): number | null {
  return usage === null || !counted(usage)
    ? null
    : chargeMicros(usage, { input: row.input_price, output: row.output_price });
}

/**
 * Settle a request that left: at its reported usage, or, with none, keeping
 * its whole reservation. Where the store fails (`false`) the attempt is
 * still `sending`, which `recover` later ends as unresolved.
 */
export function settleJudge(
  store: Attempts,
  launch: string,
  usage: Usage | null,
): boolean {
  const row = rowOf(store, launch);
  if (row === null) return false;
  const charged = chargeOf(row, usage);
  const settled = changed(
    store,
    `UPDATE attempt SET state = ?, charged = ?, input_tokens = ?, output_tokens = ?, ended_at = ?
     WHERE launch = ? AND arm = 'judge' AND state = 'sending'`,
    charged === null ? "unknown" : "settled",
    charged,
    charged === null ? null : (usage?.inputTokens ?? null),
    charged === null ? null : (usage?.outputTokens ?? null),
    currentMs(),
    launch,
  );
  if (settled) closeEnded(store, launch);
  return settled;
}

/**
 * Store what an attempt came to, once: its frozen response or the reason it
 * has none. A check ends with it. The answer is what to go on with: a result
 * that could not be stored is not used, since no later run would find it. The
 * failure then names what the attempt had come to.
 */
export function recordOutcome<T extends FrozenResponse>(
  store: Attempts,
  launch: string,
  outcome: Outcome<T, IncompleteReason>,
): Outcome<T, IncompleteReason> {
  const response = outcome.ok ? outcome.value : null;
  const stored = changed(
    store,
    `UPDATE attempt SET
       state = CASE arm WHEN 'check' THEN 'settled' ELSE state END,
       ended_at = COALESCE(ended_at, ?),
       reason = ?, response = ?, response_digest = ?, redactions = ?
     WHERE launch = ? AND reason IS NULL AND response IS NULL
       AND CASE arm WHEN 'check' THEN state = 'sending' ELSE state IN ('settled', 'unknown') END`,
    currentMs(),
    outcome.ok ? null : outcome.failure.code,
    response?.text ?? null,
    response?.digest ?? null,
    response?.redactions ?? null,
    launch,
  );
  if (stored) return outcome;
  const unstored =
    "the result could not be stored, so it is not used and no limit holds";
  return outcome.ok
    ? failed("unaffordable", unstored)
    : failed(
        "unaffordable",
        `${unstored}; it was ${outcome.failure.code}: ${outcome.failure.reason}`,
        outcome.failure,
      );
}

/** Whether the attempt's process is known to have ended. One that cannot be judged is taken to live, and the log says so, since its attempt keeps every other from beginning. */
function ownerDied(row: Row): boolean {
  const owner = decodeIdentity(row.owner);
  const verdict =
    owner === null
      ? failed("unreadable", "its record names no process")
      : isAliveSync(owner);
  if (verdict.ok) return verdict.value.state === "dead";
  log.warn(
    "an attempt's process cannot be judged, so the attempt is taken to be live",
    { launch: row.launch, why: verdict.failure.reason },
  );
  return false;
}

/**
 * Whether somebody may still store what came of an attempt whose charge is
 * settled. The process that made it says so of its own run with `over`, and
 * another one's attempt waits for as long as its process lives.
 */
export function mayStillEnd(
  store: Attempts,
  launch: string,
  over: boolean,
): boolean {
  const row = rowOf(store, launch);
  if (row === null) return true;
  return row.owner === encodeIdentity(ownIdentity()) ? !over : !ownerDied(row);
}

/** What `recover` did. */
export interface Recovered {
  /** How many attempts of dead processes it ended. */
  ended: number;
  /** What `closeReservations` left open. */
  unclosed: number | null;
}

/**
 * End the attempts whose processes died, and close the shared reservations an
 * earlier end could not. Nothing is sent, and a second call finds nothing left
 * to do.
 */
export function recover(store: Attempts, now: number = currentMs()): Recovered {
  const live = rowsWhere(store, LIVE) ?? [];
  const ended = live.filter(
    (row) =>
      ownerDied(row) &&
      changed(
        store,
        "UPDATE attempt SET state = ?, reason = ?, ended_at = ? WHERE launch = ? AND state = ?",
        row.state === "sending" ? "unknown" : "released",
        INTERRUPTED,
        now,
        row.launch,
        row.state,
      ),
  );
  return { ended: ended.length, unclosed: closeReservations(store) };
}

/**
 * Replace an unresolved charge with the usage the provider reported for it
 * later; whether it did. The procedure's total, the shared provider budget and
 * the cost ledger all follow; if either shared write fails, the attempt stays
 * marked `held` so `closeReservations` or `recover` finishes it.
 */
export function reconcile(
  store: Attempts,
  launch: string,
  usage: Usage,
): boolean {
  const row = rowOf(store, launch);
  const charged = row === null ? null : chargeOf(row, usage);
  const updated =
    charged !== null &&
    changed(
      store,
      `UPDATE attempt SET state = 'settled', charged = ?, input_tokens = ?, output_tokens = ?, held = 1,
         reconciled = 1
       WHERE launch = ? AND arm = 'judge' AND state = 'unknown'`,
      charged,
      usage.inputTokens,
      usage.outputTokens,
      launch,
    );
  if (updated) closeEnded(store, launch);
  return updated;
}
