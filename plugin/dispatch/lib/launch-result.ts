/** A session owns its result and handoff; one conditional write settles both. */
import { Defect } from "../../shared/errors.ts";
import { stateRoot } from "../receipts.ts";
import type { PickupRefusal } from "./launches.ts";
import { asResult, type SessionResult } from "./session-result-types.ts";
export { asResult, rowResult } from "./session-result-types.ts";
import type { NextOwner } from "./next-owner.ts";
import { inTransaction, stateDb } from "./state.ts";
import type { FramedResult } from "./framed-result.ts";
import { refreshEndedAfterResult } from "./closing-report-store.ts";
import { currentIso } from "../../shared/time.ts";
import { RATE_LIMIT_WAIT, type WaitFor } from "../../shared/pickup-wait-for.ts";

/** A record's recorded answer; `null` when none. */
export function readResult(
  id: string,
  root = stateRoot(),
): SessionResult | null {
  const row = stateDb(root)
    .query(
      "SELECT result, result_until, result_decision, result_wait FROM launches WHERE id = ?",
    )
    .get(id) as {
    result: string | null;
    result_until: string | null;
    result_decision: string | null;
    result_wait: string | null;
  } | null;
  return asResult(
    row?.result ?? null,
    row?.result_until ?? null,
    row?.result_decision ?? null,
    row?.result_wait ?? null,
  );
}

/** How a result is kept: `waits` and `parked` as `failed`, beside what tells them apart (`asResult`). */
function storedResult(result: SessionResult): "done" | "failed" {
  return result === "done" ? "done" : "failed";
}

/**
 * Record a session's or a follow-up pass's answer: true when this call wrote it,
 * false when the record already had one, which stands. A `waits` result
 * carries `until`: it is kept as `failed` with `until` beside it
 * (`asResult`), and what it waits for (`wait`, a rate limit's reset when
 * absent). A pickup the repository's start rules refused carries its
 * `refusal`, written with it. A `parked` result, a pass that stopped for a
 * person, carries the decision it framed (`framed`), kept as `failed` with
 * the decision beside it.
 */
export function recordResult(
  id: string,
  result: SessionResult,
  root = stateRoot(),
  next: NextOwner | null = null,
  refusal: PickupRefusal | null = null,
  until?: string,
  framed?: FramedResult,
  wait: WaitFor = RATE_LIMIT_WAIT,
): boolean {
  if (result === "waits" && until === undefined)
    throw new Defect("a waits result needs the time it waits until");
  if (result === "parked" && framed === undefined)
    throw new Defect("a parked result needs the decision it framed");
  const db = stateDb(root);
  return inTransaction(db, () =>
    writeResult(db, id, { result, next, refusal, until, wait, framed }),
  );
}

export function writeResult(
  db: ReturnType<typeof stateDb>,
  id: string,
  fields: {
    result: SessionResult;
    next: NextOwner | null;
    wait: WaitFor;
    framed: FramedResult | undefined;
    refusal: PickupRefusal | null;
    until: string | undefined;
  },
): boolean {
  const { result, next, refusal, until, framed, wait } = fields;
  const done = db
    .query(
      "UPDATE launches SET result = ?, result_at = ?, result_next = ?, result_until = ?, refusal = ?, result_decision = ?, result_wait = ? WHERE id = ? AND result IS NULL",
    )
    .run(
      storedResult(result),
      framed?.at ?? currentIso(),
      next === null ? null : JSON.stringify(next),
      until ?? null,
      refusal === null ? null : JSON.stringify(refusal),
      framed === undefined ? null : JSON.stringify(framed),
      result === "waits" ? JSON.stringify(wait) : null,
      id,
    );
  if (done.changes !== 1) return false;
  refreshEndedAfterResult(db, id);
  return true;
}
