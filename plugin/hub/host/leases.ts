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
}

const STAGES: readonly SharedStage[] = ["drive", "followup", "pickup"];

/** Where the leases are kept under the dispatcher's state root. */
function leasesDir(root: string): string {
  return join(root, "hub", "leases");
}

function fileOf(root: string, lease: HubLease): string {
  const key = JSON.stringify([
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
export function dropLease(root: string, lease: HubLease): void {
  try {
    rmSync(fileOf(root, lease), { force: true });
  } catch (error) {
    swallow(
      error,
      "a dropped hub lease stays listed until it is answered lost",
    );
  }
}

function readLease(value: unknown): HeldLease | null {
  if (!isMapping(value)) return null;
  const { repository, stage, pr, item, attempt, record, own } = value;
  const at =
    typeof value.at === "number" && Number.isSafeInteger(value.at)
      ? value.at
      : 0;
  if (
    typeof repository !== "string" ||
    !(STAGES as readonly unknown[]).includes(stage) ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    (record !== null && typeof record !== "string") ||
    (own !== null && (typeof own !== "number" || !Number.isSafeInteger(own)))
  )
    return null;
  if (stage === "pickup") {
    if (typeof item !== "string" || item === "") return null;
    return {
      repository,
      stage,
      item,
      attempt,
      record: record as string | null,
      own: own as number | null,
      at,
    };
  }
  if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1)
    return null;
  return {
    repository,
    stage: stage as SharedStage,
    pr,
    attempt,
    record: record as string | null,
    own: own as number | null,
    at,
  };
}

/** Every lease this host keeps, in no particular order. */
export function heldLeases(root: string): HeldLease[] {
  let names: string[];
  try {
    names = readdirSync(leasesDir(root));
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(error, "the hub leases could not be listed, so none is renewed");
    return [];
  }
  const leases: HeldLease[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    try {
      const lease = readLease(
        JSON.parse(readFileSync(join(leasesDir(root), name), "utf8")),
      );
      if (lease !== null) leases.push(lease);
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
