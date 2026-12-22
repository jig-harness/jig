/**
 * In-process client for `drive-state.ts` operations.
 *
 * Replaces Bun-to-Bun `scriptArgv(driveState, ...)` subprocess spawns inside
 * `drive-pr` scripts while preserving exact CLI exit codes, stderr routing,
 * lease fencing, and per-call `store.lock.dispose()` cleanup.
 */
import { driveScript, scriptArgv } from "../scripts.ts";
import { resolve } from "node:path";
import { withIsolatedForgeLimit } from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import {
  type InProcessCliOptions,
  runCliInProcess,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  type RunResult,
  run,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { reversalParkedKeys } from "./decisions.ts";
import { executeDriveState } from "./dispatch.ts";
import { prospectiveReviewRound, reviewRound } from "./review-rounds.ts";
import type { DriveState } from "./schema.ts";
import { openStore } from "./store.ts";

const DEFAULT_DRIVE_STATE_SCRIPT = driveScript("drive-state");

export interface RunDriveStateOptions extends InProcessCliOptions {
  env?: Record<string, string | undefined>;
  timeoutSec?: number;
  /** Optional script path override (used by tests injecting a failing script). */
  scriptPath?: string;
}

/**
 * Run a `drive-state.ts` command in-process (or via subprocess when a test
 * explicitly overrides `scriptPath` to a non-default path).
 */
export async function runDriveState(
  args: string[],
  opts: RunDriveStateOptions = {},
): Promise<RunResult> {
  const shared = {
    stderr: opts.stderr ?? ("pipe" as const),
    ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.timeoutSec === undefined ? {} : { timeoutSec: opts.timeoutSec }),
  };
  if (
    opts.scriptPath !== undefined &&
    resolve(opts.scriptPath) !== DEFAULT_DRIVE_STATE_SCRIPT
  ) {
    return run(scriptArgv(opts.scriptPath, args), shared);
  }
  return runCliInProcess(
    () =>
      withIsolatedForgeLimit(() =>
        executeDriveState(
          args,
          opts.env === undefined ? {} : { env: opts.env },
        ),
      ),
    shared,
  );
}

/**
 * Single-read snapshot of a PR's state + review round + optional prospective
 * round for `head`, avoiding repeated `openStore()` / JSON parse round trips.
 */
export async function readDriveStateSnapshot(
  pr: string,
  opts: {
    head?: string;
    stderr?: "pipe" | "inherit" | "ignore";
    scriptPath?: string;
  } = {},
): Promise<
  | {
      ok: true;
      state: DriveState;
      rounds: number;
      prospectiveRound: number;
    }
  | { ok: false; code: number; stderr: string }
  | null
> {
  if (
    opts.scriptPath !== undefined &&
    resolve(opts.scriptPath) !== DEFAULT_DRIVE_STATE_SCRIPT
  ) {
    return null;
  }
  type SnapshotPayload = {
    state: DriveState;
    rounds: number;
    prospectiveRound: number;
  };
  let captured: SnapshotPayload | null = null;
  const res = await runCliInProcess(
    async () => {
      const store = await openStore(pr);
      try {
        const state = store.read().state;
        const rounds = reviewRound(store, pr);
        const prospective =
          opts.head && opts.head !== ""
            ? prospectiveReviewRound(store, pr, opts.head)
            : rounds;
        captured = { state, rounds, prospectiveRound: prospective };
        return 0;
      } finally {
        store.lock.dispose();
      }
    },
    { stderr: opts.stderr ?? "ignore" },
  );
  if (res.code !== 0 || captured === null) {
    return { ok: false, code: res.code, stderr: res.stderr };
  }
  const snap: SnapshotPayload = captured;
  return { ok: true, ...snap };
}

/**
 * Single-read snapshot of parked keys, reversal-parked keys, and class-parked
 * keys (collapsing 3 sequential `drive-state.ts` reads into 1 SQLite read).
 */
export async function readParkedSetsSnapshot(
  pr: string,
  parkClass: string,
  opts: { stderr?: "pipe" | "inherit" | "ignore"; scriptPath?: string } = {},
): Promise<{
  ok: boolean;
  code: number;
  parked: Set<string>;
  reversals: Set<string>;
  byClass: Set<string>;
} | null> {
  if (
    opts.scriptPath !== undefined &&
    resolve(opts.scriptPath) !== DEFAULT_DRIVE_STATE_SCRIPT
  ) {
    return null;
  }
  type ParkedSetsPayload = {
    parked: Set<string>;
    reversals: Set<string>;
    byClass: Set<string>;
  };
  let sets: ParkedSetsPayload | null = null;
  const res = await runCliInProcess(
    async () => {
      const store = await openStore(pr);
      try {
        const state = store.read().state;
        sets = {
          parked: new Set(state.parked.map((p) => p.key)),
          reversals: new Set(
            reversalParkedKeys(state.parked, state.decisions ?? []),
          ),
          byClass: new Set(
            state.parked.filter((p) => p.class === parkClass).map((p) => p.key),
          ),
        };
        return 0;
      } finally {
        store.lock.dispose();
      }
    },
    { stderr: opts.stderr ?? "inherit" },
  );
  if (res.code !== 0 || sets === null) {
    return {
      ok: false,
      code: res.code,
      parked: new Set(),
      reversals: new Set(),
      byClass: new Set(),
    };
  }
  const resolvedSets: ParkedSetsPayload = sets;
  return {
    ok: true,
    code: 0,
    ...resolvedSets,
  };
}
