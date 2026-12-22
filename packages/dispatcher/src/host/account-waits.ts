// The dispatcher holds its host lock while writing account state. A revision
// also fences refusals left in attempt slots when a wait ends.
import { readFileSync, statSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig, Runner } from "./config.ts";
import {
  DEFAULT_LIMIT_MS,
  isResetTime,
  legacyLimitFile,
  type QuotaWindow,
} from "./quotas.ts";

const MINUTE = 60_000;
const LONGEST_MS = 31 * 86_400_000;
const retryDelays = [MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE];
const retryDelay = (strikes: number) => retryDelays[strikes - 1] ?? 60 * MINUTE;

function bootId() {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    // When the host has no boot identifier, process restarts rearm the delay.
    return crypto.randomUUID();
  }
}

const boot = bootId();
// The system uptime has the same origin across Bun processes.
const elapsedMs = () => uptime() * 1_000;

interface Deadline {
  readonly boot: string;
  readonly started: number;
  readonly duration: number;
}

export interface AccountRefusal {
  readonly key: string;
  readonly revision: number;
  readonly atMs: number;
  readonly untilMs: number;
  readonly deadline: Deadline;
  readonly windows: readonly QuotaWindow[];
}

interface AccountState {
  readonly revision: number;
  readonly strikes: number;
  readonly wait?: AccountRefusal;
  readonly pace?: Deadline;
  readonly trial?: string;
}

type Storage = Pick<HostConfig, "state" | "instance">;

const newState: AccountState = { revision: 0, strikes: 0 };
const rearm = (deadline: Deadline, now: number): Deadline =>
  deadline.boot === boot && deadline.started <= now
    ? deadline
    : { ...deadline, boot, started: now };

function remaining(deadline: Deadline | undefined, now: number) {
  if (!deadline) return 0;
  if (deadline.boot !== boot || deadline.started > now)
    return deadline.duration;
  return Math.max(0, deadline.duration - (now - deadline.started));
}

function waitLength(reset: number | undefined, now: number) {
  if (reset === undefined) return DEFAULT_LIMIT_MS;
  return isResetTime(reset)
    ? Math.min(LONGEST_MS, Math.max(0, reset - now))
    : 0;
}

function readLegacy(
  storage: Storage,
  runner: Runner,
  credential: string | undefined,
) {
  const file = legacyLimitFile(storage, runner, credential);
  const text = readPrivate(file);
  if (!text) return undefined;
  const untilMs = Number(text.split("\n")[1]);
  return isResetTime(untilMs)
    ? { untilMs, atMs: statSync(file).mtimeMs }
    : undefined;
}

export function accountWaits(storage?: Storage, elapsed = elapsedMs) {
  const records = new Map<string, AccountState>();
  const now = () => elapsed();
  // System uptime is rounded to whole seconds. Round the wait up too.
  const tick = elapsed === elapsedMs ? 1_000 : 0;
  const fileOf = (key: string) =>
    storage && join(storage.state, `${storage.instance}.account-wait-${key}`);

  function write(key: string, value: AccountState) {
    const file = fileOf(key);
    if (file) writePrivate(file, JSON.stringify(value));
    records.set(key, value);
  }

  function get(key: string): AccountState {
    const cached = records.get(key);
    if (cached) return cached;
    const file = fileOf(key);
    const raw = file && readPrivate(file);
    const saved: AccountState = raw ? JSON.parse(raw) : newState;
    const wait = saved.wait;
    const pace = saved.pace;
    const at = now();
    const deadline = wait && rearm(wait.deadline, at);
    const retry = pace && rearm(pace, at);
    const restored: AccountState = {
      ...saved,
      ...(wait && deadline && { wait: { ...wait, deadline } }),
      ...(retry && { pace: retry }),
    };
    if (deadline !== wait?.deadline || retry !== pace) write(key, restored);
    else records.set(key, restored);
    return restored;
  }

  const deadline = (duration: number): Deadline => ({
    boot,
    started: now(),
    duration: duration + tick,
  });

  function migrate(
    key: string,
    accounts: readonly {
      runner: Runner;
      credential: string | undefined;
      windows: readonly QuotaWindow[];
    }[],
    wall: number,
  ) {
    if (!storage || get(key).revision !== 0) return;
    const old = accounts.flatMap(({ runner, credential, windows }) => {
      const reading = readLegacy(storage, runner, credential);
      return reading && reading.untilMs > wall ? [{ ...reading, windows }] : [];
    });
    if (!old.length) return;
    const untilMs = Math.max(...old.map((entry) => entry.untilMs));
    const atMs = Math.max(...old.map((entry) => entry.atMs));
    const wait: AccountRefusal = {
      key,
      revision: 0,
      atMs,
      untilMs,
      deadline: deadline(waitLength(untilMs, wall)),
      windows: old.flatMap((entry) => entry.windows),
    };
    write(key, {
      revision: 1,
      strikes: 1,
      wait,
      pace: deadline(retryDelay(1)),
    });
  }

  function refusal(
    key: string,
    atMs: number,
    reset: number | undefined,
    windows: readonly QuotaWindow[],
  ): AccountRefusal {
    const duration = waitLength(reset, atMs);
    return {
      key,
      revision: get(key).revision,
      atMs,
      untilMs: atMs + duration,
      deadline: deadline(duration),
      windows,
    };
  }

  function learn(saved: AccountRefusal) {
    const { key } = saved;
    const current = get(key);
    if (current.revision !== saved.revision) return;
    const strikes = Math.min(current.strikes + 1, retryDelays.length);
    const prior = current.wait;
    const at = now();
    const held = prior && remaining(prior.deadline, at) > 0;
    const later =
      held && remaining(prior.deadline, at) > remaining(saved.deadline, at)
        ? prior
        : saved;
    write(key, {
      revision: current.revision + 1,
      strikes,
      wait: {
        ...saved,
        untilMs: later.untilMs,
        deadline: rearm(later.deadline, at),
        windows: held
          ? [
              ...new Map(
                [...prior.windows, ...saved.windows].map((window) => [
                  `${window.group ?? ""}:${window.name}`,
                  window,
                ]),
              ).values(),
            ]
          : saved.windows,
      },
      pace: rearm(
        { ...saved.deadline, duration: retryDelay(strikes) + tick },
        at,
      ),
      ...(current.trial && { trial: current.trial }),
    });
  }

  function clear(key: string, expected?: AccountRefusal) {
    const current = get(key);
    if (expected && current.wait !== expected) return;
    const { wait: _, ...rest } = current;
    // Keep an observed refusal's revision and retry interval across recovery.
    write(key, {
      ...rest,
      revision: current.revision + 1,
      strikes: Math.max(1, current.strikes),
    });
  }

  function blockedFor(key: string) {
    const { wait, pace } = get(key);
    const at = now();
    return Math.max(remaining(wait?.deadline, at), remaining(pace, at));
  }

  function take(key: string, id: string) {
    const current = get(key);
    if (current.trial || blockedFor(key) > 0) return false;
    if (!current.strikes) return true;
    const { wait: _, ...rest } = current;
    write(key, {
      ...rest,
      trial: id,
      pace: deadline(retryDelay(current.strikes)),
    });
    return true;
  }

  function finish(key: string, id: string, succeeded: boolean) {
    const current = get(key);
    if (current.trial !== id) return;
    const { trial: _, ...rest } = current;
    if (current.wait) write(key, rest);
    else if (succeeded) write(key, { revision: current.revision, strikes: 0 });
    else {
      const strikes = Math.min(current.strikes + 1, retryDelays.length);
      write(key, {
        ...rest,
        strikes,
        pace: deadline(retryDelay(strikes)),
      });
    }
  }

  return { get, migrate, refusal, learn, clear, blockedFor, take, finish };
}
