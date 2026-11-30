/**
 * A pickup held only by this machine's launch records whose state is
 * unknown: a record the tick cannot show running, and cannot show gone,
 * still holds its item and a launch slot of its account, and nothing ends
 * that hold by itself. Once the newest of those records is older than
 * `STRANDED_HOLD_MS`, the hold is **stranded**, and a person hears of it
 * (cause `needs-person`, once, then on `dispatch.renotify_after`), as a
 * drive's stranded hold is (`stranded-holds.ts`): the need names the
 * record, its account and workspace, what to settle first where a process
 * may still run, and the `jig dispatch clear` command.
 *
 * A pickup record whose processes are proved gone on this host is not read
 * here: it reads as died (`launch-recovery.ts`), so it no longer holds, and
 * its claimed item takes the stalled-pickup path. A record whose wrapper
 * still runs (`alive`) holds with no need.
 *
 * A batch's record holds each of its members: its need is raised once, on
 * the batch's anchor item, and names every member.
 */
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { holdingRecords } from "./actions/pickup-hold.ts";
import type { LaunchState, ReadRecord } from "./launches.ts";
import { strandedPickupNotice } from "./notices.ts";
import {
  clearBlock,
  STRANDED_HOLD_MS,
  STRANDED_HOLD_TEXT,
} from "./stranded-holds.ts";
import type { Action } from "./types.ts";

type Unknown = Extract<LaunchState, { kind: "unknown" }>;

/** The evidence field that names the record a stranded pickup's need is about: a batch's members find their batch's need by it. */
const RECORD_FIELD = "strandedRecord";

/** The record of unknown state that alone holds `item`, the newest of those that hold it; `null` while any holder is otherwise, or none holds it. */
function strandedHolder(
  item: string,
  launches: ReadRecord[],
): { read: ReadRecord; state: Unknown } | null {
  const holders = holdingRecords(item, launches).sort((a, b) =>
    a.record.createdAt.localeCompare(b.record.createdAt),
  );
  const read = holders.at(-1);
  if (read === undefined || holders.some((r) => r.state.kind !== "unknown"))
    return null;
  return read.state.kind === "unknown" ? { read, state: read.state } : null;
}

/** The members a batch's record holds, or the item alone. */
function heldItems(read: ReadRecord, item: string): string[] {
  const members = read.record.batchItems?.map((i) => i.key) ?? [];
  return members.length === 0 ? [item] : members;
}

/**
 * The need of a pickup that only this machine's launch records of unknown
 * state hold, past the bound; `null` inside it, while any holder is
 * otherwise, or where `raised` already carries the need of the same record
 * (a batch's, raised for another member).
 */
export function strandedPickup(
  slug: string,
  item: string,
  launches: ReadRecord[],
  nowMs: number,
  raised: readonly Action[] = [],
): Action | null {
  const held = strandedHolder(item, launches);
  if (held === null) return null;
  const { read, state } = held;
  const { record } = read;
  if (raised.some((a) => a.evidence[RECORD_FIELD] === record.id)) return null;
  const since = parseMs(record.createdAt);
  if (!Number.isFinite(since) || nowMs - since < STRANDED_HOLD_MS) return null;
  const heldSince = isoFromMs(since);
  const members = heldItems(read, item);
  const batch = record.batchItems !== undefined && members.length > 1;
  const target = batch ? (record.item ?? members[0] ?? item) : item;
  const holds = batch ? `the batch of ${members.join(", ")}` : `the item`;
  const workspace = record.workspace?.path ?? null;
  const blocked = clearBlock(state);
  const clear = `jig dispatch clear ${record.id}`;
  const settle =
    blocked === null
      ? `Look for a session it started${workspace === null ? "" : ` in its workspace (${workspace})`}; once none runs for it, run \`${clear}\`, and the next tick reads the item as a pickup with no session.`
      : `Settle this first: ${blocked}. Then run \`${clear}\`, and the next tick reads the item as a pickup with no session.`;
  return {
    stage: "notify",
    target,
    record: "runtime",
    reason: `launch record ${record.id} holds ${holds} and whether its process runs is unknown (${state.reason}); it has held it since ${heldSince}, past ${STRANDED_HOLD_TEXT}, and it keeps a launch slot of account ${record.account} taken until a person settles it (${clear})`,
    evidence: {
      [RECORD_FIELD]: record.id,
      record: record.id,
      stage: record.action,
      account: record.account,
      heldSince,
      ...(batch ? { batch: members.join(", ") } : {}),
      ...(blocked === null ? { stuck: state.reason } : { blocked }),
    },
    cause: "needs-person",
    notice: strandedPickupNotice(slug, target, {
      record: record.id,
      holds,
      account: record.account,
      why: state.reason,
      heldSince,
      settle,
      acts: [clear],
    }),
    ...(workspace === null ? {} : { workspace }),
  };
}
