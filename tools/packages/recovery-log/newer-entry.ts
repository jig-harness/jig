import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { digestBytes } from "../../../packages/hub/src/recovery-log/integrity.ts";
import type { RowChange } from "../../../packages/hub/src/storage/row-changes.ts";
import { canonicalJson } from "../../../packages/hub/src/storage/records.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./local-anchor.ts";

type Row = readonly (string | number | null)[];

/** One row of an entry, as a release writes it to the log. */
export const change = (
  table: string,
  after: Row | null,
  before: Row | null = null,
): RowChange => ({
  table_name: table,
  before_row: before && canonicalJson(before),
  after_row: after && canonicalJson(after),
});

/** Append a decision that this release never writes, in the place of the next
 * one of a stopped Hub. A newer release would have written it. */
export async function appendNewerEntry(
  logPath: string,
  partition: string,
  changes: readonly RowChange[],
) {
  using log = openLocalRecoveryAnchor(logPath);
  const fence = await log.readCoordinator("hub");
  if (!fence.ok) throw new HubFixtureError(fence.code);
  using db = new Database(logPath, { readonly: true });
  const head = db
    .query<{ seq: number; digest: string }, [string]>(
      "SELECT seq,digest FROM anchor_head WHERE p=?",
    )
    .get(partition);
  const last = db
    .query<{ serial: number; opId: string }, []>(
      `SELECT json_extract(decided_transition,'$.serial') AS serial,op_id AS opId
        FROM recovery_entry ORDER BY serial DESC LIMIT 1`,
    )
    .get();
  if (!head) throw new HubFixtureError(`no partition ${partition}`);
  const payload = new TextEncoder().encode(canonicalJson(changes));
  const appended = await log.append({
    ...fence.value,
    partition,
    expectedPrevSeq: head.seq,
    expectedPrevDigest: head.digest,
    version: 1,
    opId: randomUUID(),
    retryKey: null,
    payloadDigest: digestBytes(payload),
    payload,
    decidedTransition: canonicalJson({
      serial: (last?.serial ?? 0) + 1,
      opId: last?.opId ?? null,
      kind: "sqlite-redo-v1",
    }),
  });
  if (!appended.ok) throw new HubFixtureError(appended.code);
  return head.seq + 1;
}
