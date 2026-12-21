// What formal/quint/hub/recovery.qnt says each action does, restated in
// TypeScript without any production code. The replay compares the real storage
// with these answers. A guard that keeps an action from running in the model is
// a refusal here, so a refused call is expected by name. The digest ties this
// text to the model it restates: review both when the model changes.

import { strict as assert } from "node:assert";
import { sha256 } from "../hub-models/catalog-ops.ts";

export const MODEL_PATH = "formal/quint/hub/recovery.qnt";
export const MODEL_SHA256 =
  "7bd7a389f30fec602ad2b50416c7c618119a94348dd1ead0ddc5a53e9aa4b6c8";

export const modelDigest = (root: string) =>
  Bun.file(`${root}/${MODEL_PATH}`).text().then(sha256);

export const ACTIONS = [
  "record",
  "backup",
  "restore",
  "replayLog",
  "resume",
  "startDelayedAppend",
  "landDelayedAppend",
  "newAttempt",
  "lateResult",
  "settleCurrent",
] as const;
export type Action = (typeof ACTIONS)[number];

export interface ModelState {
  /** Obligations in the independent log, the database and the newest backup. */
  readonly logLen: number;
  readonly dbLen: number;
  readonly backupLen: number;
  readonly paused: boolean;
  readonly generation: number;
  readonly coordinator: number;
  /** The coordinator whose append is under way, or 0. */
  readonly delayed: number;
  readonly attempt: number;
  /** The attempt whose result arrives late, or 0. */
  readonly lateFrom: number;
  readonly settled: boolean;
}

export const INITIAL: ModelState = {
  logLen: 0,
  dbLen: 0,
  backupLen: 0,
  paused: false,
  generation: 1,
  coordinator: 1,
  delayed: 0,
  attempt: 1,
  lateFrom: 0,
  settled: false,
};

/** The most obligations the model records. */
const CAP = 3;

interface Rule {
  when(s: ModelState): boolean;
  next(s: ModelState): Partial<ModelState>;
}

const landsCurrent = (s: ModelState) =>
  s.delayed === s.coordinator && !s.paused && s.logLen < CAP;
const oneMore = (s: ModelState) => ({
  logLen: s.logLen + 1,
  dbLen: s.dbLen + 1,
});

const RULES: Record<Action, Rule> = {
  record: { when: (s) => !s.paused && s.logLen < CAP, next: oneMore },
  backup: { when: (s) => !s.paused, next: (s) => ({ backupLen: s.dbLen }) },
  restore: {
    when: (s) => !s.paused && s.backupLen < s.dbLen,
    next: (s) => ({
      dbLen: s.backupLen,
      paused: true,
      coordinator: s.coordinator + 1,
    }),
  },
  replayLog: {
    when: (s) => s.paused && s.dbLen < s.logLen,
    next: (s) => ({ dbLen: s.dbLen + 1 }),
  },
  resume: {
    when: (s) => s.paused && s.dbLen === s.logLen,
    next: (s) => ({ paused: false, generation: s.generation + 1 }),
  },
  startDelayedAppend: {
    when: (s) => s.delayed === 0,
    next: (s) => ({ delayed: s.coordinator }),
  },
  landDelayedAppend: {
    when: landsCurrent,
    next: (s) => ({ ...oneMore(s), delayed: 0 }),
  },
  newAttempt: {
    when: (s) => !s.paused && s.attempt < 2,
    next: (s) => ({ attempt: s.attempt + 1, lateFrom: s.attempt }),
  },
  // The result of an older attempt settles nothing.
  lateResult: { when: () => false, next: () => ({}) },
  settleCurrent: {
    when: (s) => !s.paused && s.logLen > 0,
    next: () => ({ settled: true }),
  },
};

export interface ModelStep {
  accepted: boolean;
  state: ModelState;
}

/** The model's answer to one attempted action. Landing and reporting late use
    up what was under way even when they are refused. */
export function modelStep(state: ModelState, action: Action): ModelStep {
  const { when, next } = RULES[action];
  // The cap is a bound of the search. Storage has none, so a trace that meets
  // it would compare nothing.
  const adds = action === "record" || action === "landDelayedAppend";
  assert(!adds || state.logLen < CAP, "the trace leaves the model's bounds");
  if (when(state))
    return { accepted: true, state: { ...state, ...next(state) } };
  const spent =
    action === "landDelayedAppend"
      ? { delayed: 0 }
      : action === "lateResult"
        ? { lateFrom: 0 }
        : {};
  return { accepted: false, state: { ...state, ...spent } };
}
