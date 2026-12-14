/**
 * The hub leases this host holds, kept on the host so the dispatcher's tick
 * and the change probe renew them in one batched `renew`, the tick ends the
 * ones whose launch has ended, and the first `hello` after an outage replays
 * them ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * Each lease is one file under `<state root>/hub/leases/`, named by a digest
 * of its target and attempt, so the tick, the probe and a launch's wrapper
 * never rewrite one file together: keeping one writes its file, dropping one
 * removes it. A file that does not read is skipped; its lease lapses in the
 * hub on its own.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import type { SharedStage } from "../../shared/records/shared.ts";
import type { HubLease } from "./claim-session.ts";

/** A lease this host holds, with the launch it was granted for. */
export interface HeldLease extends HubLease {
  /** The launch record the claim was made for; `null` for a person's run. */
  readonly record: string | null;
  /** The forge claim the grant fronts (a comment id); `null` for a pickup, whose fence is the tracker's claim. */
  readonly own: number | null;
  /** When it was kept (epoch milliseconds): a launch whose record is not yet written is given time before its grant is ended. */
  readonly at: number;
  /** The hub this host enrolled with when it took the grant (its pinned fingerprint): a re-enrollment keeps the previous hub's grants apart. */
  readonly hub?: string;
  /** A recovery cycle has not replayed it yet: the tick keeps it out of a renewal until a `hello` answers it. */
  readonly replayDue?: boolean;
}

const STAGES: readonly SharedStage[] = ["drive", "followup", "pickup"];

/**
 * Where the leases are kept under the dispatcher's state root. The root is
 * this host's own, one per dispatcher database, so it already keeps one
 * enrollment's grants apart from another's; the pinned hub is part of each
 * lease so a host that re-enrolls with another hub never reads this hub's
 * grants as its own, nor drops them.
 */
function leasesDir(root: string): string {
  return join(root, "hub", "leases");
}

function fileOf(root: string, lease: HeldLease): string {
  const key = JSON.stringify([
    lease.hub ?? null,
    lease.repository.toLowerCase(),
    lease.stage,
    lease.pr ?? null,
    lease.item ?? null,
    lease.attempt,
  ]);
  const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return join(leasesDir(root), `${name}.json`);
}

/** Keep `lease`; a failure to write it only costs its renewal, and the hub lets it lapse. */
export function keepLease(root: string, lease: HeldLease): void {
  const path = fileOf(root, lease);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(leasesDir(root), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(lease), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } catch (error) {
    swallow(error, "an unkept hub lease is not renewed and lapses in the hub");
    try {
      rmSync(temporary, { force: true });
    } catch (cleanup) {
      swallow(cleanup, "a private temporary lease file is left behind");
    }
  }
}

/** Forget `lease`. */
export function dropLease(root: string, lease: HeldLease): void {
  try {
    rmSync(fileOf(root, lease), { force: true });
  } catch (error) {
    swallow(
      error,
      "a dropped hub lease stays listed until it is answered lost",
    );
  }
}

/** Keep `lease` for a recovery cycle no `hello` has replayed yet. */
export function keepReplayDue(root: string, lease: HeldLease): void {
  keepLease(root, { ...lease, replayDue: true });
}

/** Mark `lease` as one a `hello` answered, so a renewal may settle it. */
export function markReplayed(root: string, lease: HeldLease): void {
  if (lease.replayDue !== true) return;
  const { replayDue: _answered, ...rest } = lease;
  keepLease(root, rest);
}

/** The target a lease file names, with its attempt; null where it does not read. */
function readTarget(value: Record<string, unknown>): HubLease | null {
  const { repository, stage, pr, item, attempt } = value;
  if (
    typeof repository !== "string" ||
    !(STAGES as readonly unknown[]).includes(stage) ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1
  )
    return null;
  if (stage === "pickup")
    return typeof item === "string" && item !== ""
      ? { repository, stage: "pickup", item, attempt }
      : null;
  return typeof pr === "number" && Number.isSafeInteger(pr) && pr >= 1
    ? { repository, stage: stage as SharedStage, pr, attempt }
    : null;
}

function readLease(value: unknown): HeldLease | null {
  if (!isMapping(value)) return null;
  const target = readTarget(value);
  if (target === null) return null;
  const { record, own } = value;
  if (
    (record !== null && typeof record !== "string") ||
    (own !== null && (typeof own !== "number" || !Number.isSafeInteger(own))) ||
    (value.hub !== undefined && typeof value.hub !== "string")
  )
    return null;
  const at =
    typeof value.at === "number" && Number.isSafeInteger(value.at)
      ? value.at
      : 0;
  const hub = typeof value.hub === "string" ? value.hub : undefined;
  const replayDue = value.replayDue === true ? true : undefined;
  return {
    ...target,
    record: record as string | null,
    own: own as number | null,
    at,
    ...(hub === undefined ? {} : { hub }),
    ...(replayDue === undefined ? {} : { replayDue }),
  };
}

/** Every lease this host keeps, in no particular order; only `hub`'s, where named. */
export function heldLeases(root: string, hub?: string): HeldLease[] {
  let names: string[];
  try {
    names = readdirSync(leasesDir(root));
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(error, "the hub leases could not be listed, so none is renewed");
    return [];
  }
  const leases: HeldLease[] = [];
  const files = names
    .filter((name) => name.endsWith(".json"))
    .sort((left, right) => left.localeCompare(right));
  for (const name of files) {
    try {
      const lease = readLease(
        JSON.parse(readFileSync(join(leasesDir(root), name), "utf8")),
      );
      if (lease === null) continue;
      // Another enrollment's grant is never this hub's: it is kept until
      // that enrollment is lived with again.
      if (hub !== undefined && lease.hub !== hub) continue;
      leases.push(lease);
    } catch (error) {
      swallow(error, "an unreadable hub lease file is skipped");
    }
  }
  return leases;
}

/** Whether `lease` is the hub claim fronting `target`'s forge claim `own` of `stage`. */
export function fronts(
  lease: HeldLease,
  target: {
    repository: string;
    stage: SharedStage;
    pr?: number;
    item?: string;
  },
  own: number | null,
): boolean {
  return (
    lease.repository.toLowerCase() === target.repository.toLowerCase() &&
    lease.stage === target.stage &&
    (lease.pr ?? null) === (target.pr ?? null) &&
    (lease.item ?? null) === (target.item ?? null) &&
    (own === null || lease.own === own)
  );
}
