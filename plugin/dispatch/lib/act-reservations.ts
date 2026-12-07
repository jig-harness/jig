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
 * restarted) holds nothing and is removed by the next reader.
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
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { failureText } from "./text.ts";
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

function parsed(text: string): (Reservation & { holder: unknown }) | null {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const { id, run, account, kind, repo, target } = v;
  return typeof id === "string" &&
    typeof run === "string" &&
    typeof account === "string" &&
    typeof kind === "string" &&
    (LOAD_KINDS as readonly string[]).includes(kind) &&
    typeof repo === "string" &&
    typeof target === "string"
    ? {
        id,
        run,
        account,
        kind: kind as LoadKind,
        repo,
        target,
        holder: v.holder,
      }
    : null;
}

/**
 * The reservations whose writers still run; a reservation whose writer is
 * gone is removed. One that does not read, or names a kind of launch this
 * version does not know, is counted by no one.
 */
export function liveReservations(root: string): Reservation[] {
  let names: string[];
  try {
    names = readdirSync(directory(root));
  } catch (error) {
    swallow(error, "no slot reservation has been written");
    return [];
  }
  const out: Reservation[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory(root), name);
    let reservation: ReturnType<typeof parsed>;
    try {
      reservation = parsed(readFileSync(path, "utf8"));
    } catch (error) {
      swallow(error, `the slot reservation ${path} does not read`);
      continue;
    }
    if (reservation === null) continue;
    if (writerGone(reservation.holder)) {
      rmSync(path, { force: true });
      continue;
    }
    const { holder: _holder, ...kept } = reservation;
    out.push(kept);
  }
  return out;
}
