/**
 * Each account's usage-limit wall, as the dispatcher records it, under
 * `~/.local/state/jig/dispatch/walls/<account>/`. A launch that ends with
 * `drive.ts`'s exit `16` writes one file there with the reset the drive
 * recorded, or, when the reset is unknown, `wall_backoff` from the stop.
 *
 * Every write is a file of its own and the wall is the latest reset of all
 * of them, so a write can never move the reset earlier, however many
 * sessions write the same account's wall at once. A file whose reset has
 * passed lifts nothing a later one holds, and is removed by the next read.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { stateRoot } from "../receipts.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { credentialCommandWall } from "./credential-state.ts";

export interface Wall {
  account: string;
  /** When the wall lifts. */
  resetAt: string;
  /** Where the reset came from: the drive's record, or the backoff. */
  source: string;
  /**
   * The account's vendor and configuration directory when the wall was
   * written: its stable identity, which a rename of the account keeps. A wall
   * without them is read by the name of its directory.
   */
  vendor?: string;
  configDir?: string;
  /** A provider refusal, shared-account reserve hold, or outside-consumer report the wall stands for; absent for an ordinary usage-limit wall. */
  refusal?:
    | "rate-limited"
    | "too-costly"
    | "unauthorized"
    | "reserve"
    | "outside-consumer";
  /** When that refusal was read; absent for a usage-limit wall. */
  since?: string;
}

function wallsDir(account: string, root: string): string {
  return join(root, "walls", account);
}

/** Record a wall for `account`, lifting at `resetAt`. */
export function writeWall(wall: Wall, root = stateRoot()): string {
  const dir = wallsDir(wall.account, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${currentMs()}-${crypto.randomUUID().slice(0, 8)}.json`;
  const path = join(dir, name);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(wall)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return path;
}

function readWallFile(path: string): Wall | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isMapping(value) &&
      typeof value.account === "string" &&
      typeof value.resetAt === "string" &&
      Number.isFinite(parseMs(value.resetAt))
      ? (value as unknown as Wall)
      : null;
  } catch (error) {
    swallow(error, `${path} is not a wall`);
    return null;
  }
}

function wallDirectoryEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * When a clock is given, skip expired walls during the read and remove them,
 * unless `prune` is false.
 */
function* wallFiles(
  dir: string,
  nowMs?: number,
  prune = true,
): Generator<{ path: string; wall: Wall }> {
  for (const name of wallDirectoryEntries(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    const wall = readWallFile(path);
    if (wall === null) continue;
    if (nowMs !== undefined && parseMs(wall.resetAt) <= nowMs) {
      if (prune) rmSync(path, { force: true });
    } else yield { path, wall };
  }
}

export function latestOf(walls: readonly Wall[]): Wall | null {
  let latest: Wall | null = null;
  for (const wall of walls)
    if (latest === null || parseMs(wall.resetAt) > parseMs(latest.resetAt))
      latest = wall;
  return latest;
}

/**
 * The wall in effect on `account` at `nowMs`: the latest reset any write
 * recorded, while it is still ahead; `null` when none is. Files whose reset
 * has passed are removed.
 */
export function wallOf(
  account: string,
  nowMs: number,
  root = stateRoot(),
): Wall | null {
  return latestOf(
    Array.from(wallFiles(wallsDir(account, root), nowMs), ({ wall }) => wall),
  );
}

type WallAccount = { name: string; vendor: string; configDir: string };

function belongsTo(wall: Wall, dir: string, account: WallAccount): boolean {
  if (typeof wall.vendor !== "string" || typeof wall.configDir !== "string")
    return dir === account.name;
  return wall.vendor === account.vendor && wall.configDir === account.configDir;
}

/** Read the wall files belonging to an account even across a rename. */
function* accountWallFiles(
  account: WallAccount,
  root: string,
  nowMs?: number,
  prune = true,
): Generator<{ path: string; wall: Wall }> {
  for (const dir of wallDirectoryEntries(join(root, "walls")))
    for (const entry of wallFiles(wallsDir(dir, root), nowMs, prune))
      if (belongsTo(entry.wall, dir, account)) yield entry;
}

/**
 * The wall in effect on the account, including a failed credential resolution.
 * A reader that must change nothing passes `prune: false`, which leaves the
 * files whose reset has passed in place and reads the state database without
 * creating, migrating or writing it.
 */
export function accountWall(
  account: WallAccount,
  nowMs: number,
  root = stateRoot(),
  prune = true,
): Wall | null {
  const mine: Wall[] = [];
  for (const { wall } of accountWallFiles(account, root, nowMs, prune))
    mine.push(wall);
  const command = credentialCommandWall(account, nowMs, root, !prune);
  if (command !== null) mine.push({ account: account.name, ...command });
  return latestOf(mine);
}

/** Lift credential refusal walls, including those written before they had a class. */
export function clearCredentialWalls(
  account: WallAccount,
  before: number,
  root = stateRoot(),
): void {
  for (const { path, wall } of accountWallFiles(account, root)) {
    const credential =
      wall.refusal === "unauthorized" ||
      (wall.refusal === undefined &&
        typeof wall.source === "string" &&
        wall.source.startsWith("the credential was refused (unauthorized):"));
    const writtenAt =
      wall.since === undefined
        ? Number(basename(path).split("-", 1)[0])
        : parseMs(wall.since);
    if (credential && writtenAt <= before) rmSync(path, { force: true });
  }
}
