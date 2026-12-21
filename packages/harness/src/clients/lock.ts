// Scope: exclusive process-liveness lock for agent client updates, rollbacks
// and pruning. Guarantees two timers never race on staging, versioned folders,
// state.json or installation.json, and cleanly takes over if an earlier run
// was SIGKILLed.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tryFileLockSync } from "../../../../plugin/shared/file-lock.ts";
import { processIdentity, standingOf, thisProcess } from "../proc.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { parseJson } from "../shape.ts";
import { TOOL_IDS } from "../tools.ts";
import {
  clientsDir,
  lockPath,
  STAGING_PREFIX,
  toolStagingDir,
} from "./types.ts";

/** Writes `identity` to a staged file and links it to `target`; false on EEXIST. */
function publishLock(target: string, body: string): Outcome<boolean> {
  const staged = `${target}.init-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(staged, "wx", 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(staged, target);
    return ok(true);
  } catch (error) {
    if (errorName(error) === "EEXIST") return ok(false);
    return refuse(
      "dependency-unavailable",
      `cannot create client update lock (${errorName(error)})`,
    );
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Reads the recorded holder text, or null if the lock disappeared. */
function readHolderText(path: string): Outcome<string | null> {
  try {
    return ok(readFileSync(path, "utf8"));
  } catch (error) {
    if (errorName(error) === "ENOENT") return ok(null);
    return refuse(
      "dependency-unavailable",
      `cannot read client update lock (${errorName(error)})`,
    );
  }
}

/** Attempts to take over a lock whose recorded holder is provably gone. */
function tryTakeOverDead(
  lock: string,
  seen: string,
  mine: string,
): Outcome<boolean> {
  const parsed = parseJson(seen, processIdentity, "client lock");
  if (!parsed.ok)
    return refuse(
      "dependency-unavailable",
      `another client update lock at ${lock} cannot be parsed; remove it after inspection`,
    );
  const standing = standingOf(parsed.value);
  if (standing === "running")
    return refuse(
      "dependency-unavailable",
      `another client update is running (pid ${parsed.value.pid})`,
    );
  if (standing !== "gone")
    return refuse(
      "dependency-unavailable",
      `another client update lock at ${lock} cannot be proven dead (pid ${parsed.value.pid}); remove it after inspection`,
    );
  const taken = tryFileLockSync(
    lock,
    () => {
      const current = readHolderText(lock);
      if (!current.ok) return current;
      if (current.value === seen) rmSync(lock, { force: true });
      return publishLock(lock, mine);
    },
    { root: dirname(lock), name: "client-takeover" },
  );
  if (taken === null)
    return refuse(
      "dependency-unavailable",
      "another client update is recovering the lock; retry shortly",
    );
  return taken.value;
}

/** Handles contention when `publishLock` observed an existing lock file. */
function resolveContendedLock(lock: string, mine: string): Outcome<void> {
  const seen = readHolderText(lock);
  if (!seen.ok) return seen;
  const acquired =
    seen.value === null
      ? publishLock(lock, mine)
      : tryTakeOverDead(lock, seen.value, mine);
  if (!acquired.ok) return acquired;
  return acquired.value
    ? ok(undefined)
    : refuse("dependency-unavailable", "another client update is running");
}

/** Acquires the client update lock exclusively or refuses immediately. */
function acquireLock(home: string): Outcome<() => void> {
  const dir = clientsDir(home);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot prepare client state directory ${dir} (${errorName(error)})`,
    );
  }
  const lock = lockPath(home);
  const mine = `${JSON.stringify(thisProcess())}\n`;
  const first = publishLock(lock, mine);
  if (!first.ok) return first;
  if (!first.value) {
    const resolved = resolveContendedLock(lock, mine);
    if (!resolved.ok) return resolved;
  }
  return ok(() => {
    const nowText = readHolderText(lock);
    if (nowText.ok && nowText.value === mine) rmSync(lock, { force: true });
  });
}

/** Removes orphaned `.staging-*` directories left by a killed or failed update. */
export function cleanStagingDirs(home: string): void {
  const roots = [
    clientsDir(home),
    ...TOOL_IDS.map((tool) => toolStagingDir(home, tool)),
  ];
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(STAGING_PREFIX))
        rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

/** Runs `body` while holding the exclusive client update lock. */
export async function withClientLock<T>(
  home: string,
  body: () => Promise<T>,
): Promise<Outcome<T>> {
  const lock = acquireLock(home);
  if (!lock.ok) return lock;
  try {
    return ok(await body());
  } finally {
    lock.value();
  }
}
