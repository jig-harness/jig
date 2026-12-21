// The recovery rule replayed against the real SQLite storage with the recovery
// log in a separate process. Every expected state comes from expected.ts, which
// restates the Quint model and imports no production code.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import * as storage from "../../../packages/hub/src/storage/index.ts";
import { fixture } from "../../design/hub-storage-fixture.ts";
import traces from "../fixtures/hub-storage-quint-traces.json";
import {
  buildMutatedStorage,
  type Replacement,
} from "../hub-replay/mutated-storage.ts";
import type { StorageModule } from "../hub-replay/storage-world.ts";
import {
  type Action,
  ACTIONS,
  INITIAL,
  MODEL_PATH,
  MODEL_SHA256,
  modelDigest,
  modelStep,
} from "./expected.ts";
import { LogProcess } from "./log-client.ts";
import { OBLIGATION } from "./log-process.ts";
import {
  type Difference,
  firstDifference,
  RecoveryReplay,
} from "./recovery.ts";

const root = resolve(import.meta.dir, "../../..");
const STORAGE = "packages/hub/src/storage";

async function withReplay<T>(
  module: StorageModule,
  use: (replay: RecoveryReplay) => Promise<T>,
): Promise<T> {
  const replay = await RecoveryReplay.start(module);
  try {
    return await use(replay);
  } finally {
    await replay.close();
  }
}

/** What the model says the actions of a trace answer, in order. */
function answers(actions: readonly Action[]) {
  let state = INITIAL;
  return actions.map((action) => {
    const step = modelStep(state, action);
    state = step.state;
    return step.accepted;
  });
}

const TRACES: {
  what: string;
  actions: Action[];
  /** The step the trace is about, and the model's answer there. */
  turns: [step: number, accepted: boolean][];
}[] = [
  {
    what: "a restore from an older backup stays closed until the log gave back each lost obligation",
    actions: [
      "record",
      "backup",
      "record",
      "record",
      "restore",
      "resume",
      "replayLog",
      "resume",
      "replayLog",
      "resume",
      "settleCurrent",
    ],
    turns: [
      [5, false],
      [7, false],
      [9, true],
      [10, true],
    ],
  },
  {
    what: "a fenced coordinator's delayed append does not land while recovery is paused",
    actions: [
      "backup",
      "record",
      "startDelayedAppend",
      "restore",
      "landDelayedAppend",
      "replayLog",
      "resume",
      "record",
    ],
    turns: [
      [4, false],
      [6, true],
    ],
  },
  {
    what: "a fenced coordinator's delayed append does not land after recovery opened",
    actions: [
      "backup",
      "record",
      "startDelayedAppend",
      "restore",
      "replayLog",
      "resume",
      "landDelayedAppend",
      "record",
      "settleCurrent",
    ],
    turns: [
      [5, true],
      [6, false],
      [7, true],
    ],
  },
  {
    what: "the current coordinator's delayed append lands with its commit and survives a restore",
    actions: [
      "startDelayedAppend",
      "landDelayedAppend",
      "restore",
      "replayLog",
      "resume",
      "startDelayedAppend",
      "landDelayedAppend",
    ],
    turns: [
      [1, true],
      [6, true],
    ],
  },
  {
    what: "a late result of attempt 1 does not settle attempt 2",
    actions: ["record", "newAttempt", "lateResult", "settleCurrent"],
    turns: [
      [2, false],
      [3, true],
    ],
  },
  {
    what: "a late result does not settle an attempt that only the log gave back",
    actions: [
      "backup",
      "record",
      "newAttempt",
      "restore",
      "replayLog",
      "resume",
      "lateResult",
      "settleCurrent",
    ],
    turns: [
      [6, false],
      [7, true],
    ],
  },
  {
    what: "a late result does not settle an attempt made after the restore",
    actions: [
      "backup",
      "record",
      "restore",
      "replayLog",
      "resume",
      "newAttempt",
      "lateResult",
      "settleCurrent",
    ],
    turns: [
      [5, true],
      [6, false],
      [7, true],
    ],
  },
];

test("the expected states restate the registered model, and the traces use every action", async () => {
  expect(await modelDigest(root)).toBe(MODEL_SHA256);
  const used = new Set(TRACES.flatMap(({ actions }) => actions));
  expect([...used].sort()).toEqual([...ACTIONS].sort());
});

for (const { what, actions, turns } of TRACES)
  test(what, async () => {
    const given = answers(actions);
    for (const [step, accepted] of turns) expect(given[step]).toBe(accepted);
    await withReplay(storage, async (replay) => {
      expect(await firstDifference(replay, actions)).toBeUndefined();
    });
  });

/** The actions Quint recorded on its way to a seeded fault of this model. */
function recordedActions(fault: string): Action[] {
  const trace = traces.traces.find((entry) => entry.fault === fault);
  if (trace?.model !== MODEL_PATH) throw new Error(`No trace of ${fault}`);
  expect(trace.modelSha256).toBe(MODEL_SHA256);
  const [first, ...actions] = trace.actions;
  expect(first).toBe("init");
  return actions.map((name) => {
    const action = ACTIONS.find((known) => known === name);
    if (!action) throw new Error(`The replay has no action ${name}`);
    return action;
  });
}

const FAULTS: {
  fault: string;
  broken: string;
  replacements?: Replacement[];
  acceptStale?: true;
  shows(difference: Difference): void;
}[] = [
  {
    fault: "fault-resume-with-gap",
    broken: "a recovery that does not compare its tail with the log's head",
    replacements: [
      {
        file: `${STORAGE}/recover.ts`,
        find: "if (!sameCheckpoint(previous, head))",
        replace: "if (false)",
      },
    ],
    shows({ action, shown }) {
      expect(action).toBe("resume");
      expect(shown).toMatchObject({ accepted: true, paused: false });
      expect(shown.dbLen).toBeLessThan(shown.logLen);
    },
  },
  {
    fault: "fault-delayed-append",
    broken: "a log that does not compare the fence of an append",
    acceptStale: true,
    shows({ action, expected, shown }) {
      expect(action).toBe("landDelayedAppend");
      expect(shown.logLen).toBe(expected.logLen + 1);
    },
  },
  {
    fault: "fault-late-settlement",
    broken: "a result that closes whichever attempt is open",
    replacements: [
      {
        file: `${STORAGE}/result.ts`,
        find: "const open = stored.terminal === null;",
        replace: "const open = true;",
      },
      {
        file: `${STORAGE}/result.ts`,
        find: `UPDATE attempt SET terminal=\${outcome}
    WHERE p='work' AND work_id=\${workId} AND attempt_no=\${attempt}`,
        replace: `UPDATE attempt SET terminal=\${outcome}
    WHERE p='work' AND work_id=\${workId} AND terminal IS NULL`,
      },
    ],
    shows({ action, shown }) {
      expect(action).toBe("lateResult");
      expect(shown.serving).toMatchObject({ attempt: 2, settled: true });
    },
  },
];

for (const { fault, broken, replacements, acceptStale, shows } of FAULTS)
  test(`Quint's trace of ${fault} agrees with storage and catches ${broken}`, async () => {
    const actions = recordedActions(fault);
    await withReplay(storage, async (replay) => {
      expect(await firstDifference(replay, actions)).toBeUndefined();
    });
    const built = await buildMutatedStorage(root, replacements ?? []);
    try {
      await withReplay(built.module, async (replay) => {
        if (acceptStale) await replay.damage("acceptStale");
        const found = await firstDifference(replay, actions);
        if (!found) throw new Error("the fault was not caught");
        expect(found.step).toBe(actions.length - 1);
        shows(found);
      });
    } finally {
      built.cleanup();
    }
  });

test("an entry missing inside the log keeps every recovery closed", async () => {
  await withReplay(storage, async (replay) => {
    const before: Action[] = ["backup", "record", "record", "record"];
    expect(await firstDifference(replay, before)).toBeUndefined();
    const [, lost] = await replay.obligations();
    await replay.damage("lose", lost);
    await replay.act("restore");
    // The log hands out every other entry and refuses nothing itself.
    for (const _ of before.slice(1)) await replay.act("replayLog");
    for (const refusals of [1, 2]) {
      expect(await replay.act("resume")).toMatchObject({
        accepted: false,
        paused: true,
        dbLen: 0,
      });
      expect(replay.refusedRecoveries).toBe(refusals);
    }
  });
});

const hold = (requestId: string) =>
  ({
    action: "hold",
    requestId,
    actor: "operator",
    revision: 1,
    target: "unrelated",
  }) as const;

/** A Hub database and the path of its log, with nothing running yet. */
function stored() {
  const files = fixture();
  return {
    ...files,
    logPath: join(files.dir, "log.sqlite"),
    partitions: files.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all()
      .map(({ p }) => p),
    obligations() {
      using db = new Database(files.config.databasePath, { readonly: true });
      return db
        .query<{ id: string }, []>(
          "SELECT request_id AS id FROM control_request ORDER BY request_id",
        )
        .all()
        .map(({ id }) => id);
    },
  };
}

async function reconciled(
  log: LogProcess,
  config: ReturnType<typeof fixture>["config"],
) {
  const opened = await storage.recoverHubStorage(config, {
    log: log.port,
    coordinator: log.port,
    expectedFence: await log.coordinator(),
    reason: "reconcile",
    now: () => 200,
  });
  if (!opened.ok) throw new Error(opened.code);
  return opened.value;
}

const FIRST = `${OBLIGATION}1`;
const SECOND = `${OBLIGATION}2`;

/** After a kill, the next Hub holds exactly what the log holds, and asking for
    the same obligation again leaves it there once. */
async function settlesOnce(
  files: ReturnType<typeof stored>,
  logged: readonly string[],
) {
  const log = await LogProcess.start(files.logPath, files.partitions);
  try {
    expect(await log.obligations()).toHaveLength(logged.length);
    using next = await reconciled(log, files.config);
    expect(files.obligations()).toEqual([...logged]);
    expect(await next.recordWorkControl(hold(SECOND))).toEqual({
      ok: true,
      changed: !logged.includes(SECOND),
    });
    expect(files.obligations()).toEqual([FIRST, SECOND]);
    expect(await log.obligations()).toHaveLength(2);
  } finally {
    await log.stop();
  }
}

test.each([
  { when: "before", logged: [FIRST] },
  { when: "after", logged: [FIRST, SECOND] },
])(
  "a log process killed $when its append commits leaves one outcome the next Hub finds",
  async ({ when, logged }) => {
    using files = stored();
    const log = await LogProcess.start(files.logPath, files.partitions);
    try {
      using hub = await reconciled(log, files.config);
      expect(await hub.recordWorkControl(hold(FIRST))).toMatchObject({
        ok: true,
      });
      await log.ask("killAtNextAppend", when);
      expect(await hub.recordWorkControl(hold(SECOND))).toMatchObject({
        ok: false,
        code: "recovery-paused",
      });
      expect(await log.ended()).toBe("SIGKILL");
      // The Hub cannot tell whether the entry landed, so it stops deciding.
      expect(hub.serving()).toBe(false);
      expect(files.obligations()).toEqual([FIRST]);
    } finally {
      await log.stop();
    }
    await settlesOnce(files, logged);
  },
);

test.each([
  { when: "before", logged: [FIRST] },
  { when: "after", logged: [FIRST, SECOND] },
])(
  "a Hub killed $when its append reaches the log leaves one outcome the next Hub finds",
  async ({ when, logged }) => {
    using files = stored();
    const log = await LogProcess.start(files.logPath, files.partitions);
    try {
      using hub = await reconciled(log, files.config);
      expect(await hub.recordWorkControl(hold(FIRST))).toMatchObject({
        ok: true,
      });
    } finally {
      await log.stop();
    }
    const killed = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "hub-process.ts"),
        files.config.databasePath,
        files.logPath,
        when,
        SECOND,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(killed.signalCode, killed.stderr.toString()).toBe("SIGKILL");
    expect(files.obligations()).toEqual([FIRST]);
    await settlesOnce(files, logged);
  },
);
