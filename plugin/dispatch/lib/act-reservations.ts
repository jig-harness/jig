/**
 * The account slots a tick admitted a launch on while it waits, outside
 * the act lock, for that launch's workspace to open. Until the workspace
 * opens the launch has no record, so nothing else on the host would count
 * its slot: the reservation, one file under `reservations/` in the state
 * directory, stands for it, and every tick's admission counts it
 * (`act-yield.ts`).
 *
 * A reservation names the process that wrote it. The tick removes it under
 * the act lock once the open is over, before it writes the launch's record
 * or gives up the launch, so a tick holding the act lock sees either the
 * reservation or the record, never both and never neither while the slot is
 * taken. One whose writer is gone (judged dead, or from before the host last
 * restarted) holds nothing and is removed by the next reader. One that cannot
 * be read, or that this version cannot understand, is reported to the reader,
 * which can then tell no slot free.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  lockIdentity,
} from "../../shared/liveness.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { LoadKind } from "./dashboard-contract.ts";
import { LOAD_KINDS } from "./load-config.ts";

/** One admitted launch's slot, held while its workspace opens. */
export interface Reservation {
  id: string;
  /** The tick that wrote it (`TickReceipt.runId`). */
  run: string;
  account: string;
  kind: LoadKind;
  /** The repository's forge slug. */
  repo: string;
  target: string;
}

/** The directory reservations are kept in. */
function directory(root: string): string {
  return join(root, "reservations");
}

function fileOf(root: string, id: string): string {
  return join(directory(root), `${id}.json`);
}

/** Write a reservation; the failure, when it could not be written, leaves nothing behind. */
export function reserveSlot(
  root: string,
  reservation: Reservation,
): Outcome<void, "unwritten"> {
  const path = fileOf(root, reservation.id);
  const staged = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(directory(root), { recursive: true, mode: 0o700 });
    writeFileSync(
      staged,
      JSON.stringify({
        ...reservation,
        holder: encodeIdentity(lockIdentity()),
      }),
      { mode: 0o600 },
    );
    renameSync(staged, path);
    return ok(undefined);
  } catch (error) {
    rmSync(staged, { force: true });
    return failed(
      "unwritten",
      `the slot reservation could not be written: ${failureText(error)}`,
    );
  }
}

/** Remove a reservation; one already gone is removed. */
export function unreserveSlot(root: string, id: string): void {
  try {
    rmSync(fileOf(root, id), { force: true });
  } catch (error) {
    swallow(error, `the slot reservation ${id} could not be removed`);
  }
}

/** Whether a reservation's writer is gone: judged dead, never one that cannot be judged. */
function writerGone(holder: unknown): boolean {
  const identity = decodeIdentity(holder);
  if (identity === null) return false;
  const verdict = isAliveSync(identity);
  return verdict.ok && verdict.value.state === "dead";
}

/** The fields a reservation names, each a string. */
const FIELDS = ["id", "run", "account", "kind", "repo", "target"] as const;

function understood(v: Record<string, unknown>): boolean {
  return (
    FIELDS.every((field) => typeof v[field] === "string") &&
    (LOAD_KINDS as readonly unknown[]).includes(v.kind)
  );
}

/** What one reservation file says: a live reservation, nothing (removed, or its writer gone), or why it cannot be told. */
function readOne(path: string): Reservation | { unread: string } | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    const v = (value ?? {}) as Record<string, unknown>;
    if (writerGone(v.holder)) {
      rmSync(path, { force: true });
      return null;
    }
    if (!understood(v)) return { unread: `${path} is not a reservation` };
    const { holder: _holder, ...kept } = v;
    return kept as unknown as Reservation;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    return { unread: `${path}: ${failureText(error)}` };
  }
}

/** The reservations a read established, and why any could not be. */
export interface Reservations {
  live: Reservation[];
  unread: string[];
}

/**
 * The reservations whose writers still run; a reservation whose writer is
 * gone is removed. A directory or file that does not read, and a file this
 * version does not understand, is listed as unread: its slot cannot be told.
 */
export function liveReservations(root: string): Reservations {
  const out: Reservations = { live: [], unread: [] };
  let names: string[];
  try {
    names = readdirSync(directory(root));
  } catch (error) {
    // No directory: no reservation has been written.
    if (errnoCode(error) !== "ENOENT")
      out.unread.push(`${directory(root)}: ${failureText(error)}`);
    return out;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const read = readOne(join(directory(root), name));
    if (read === null) continue;
    if ("unread" in read) out.unread.push(read.unread);
    else out.live.push(read);
  }
  return out;
}
