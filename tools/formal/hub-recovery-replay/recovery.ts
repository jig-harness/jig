// Replays the actions of formal/quint/hub/recovery.qnt through the real SQLite
// storage, with the recovery log in a process of its own (log-process.ts), and
// shows after each action what the model's state holds.
//
// How an action is made real:
//
// - record: the Hub commits one more operator hold, its `obligation`.
// - backup: the Hub's database is copied.
// - restore: a copy of that backup starts a recovery, which fences the running
//   Hub in the log and waits before it reads the log. The replaced Hub runs on.
// - replayLog: the log's process hands out one more of the lost obligations.
// - resume: the recovery reads what the log hands out and opens, or refuses.
// - startDelayedAppend / landDelayedAppend: the append of one more obligation
//   is held back on its way to the log's process, then sent.
// - newAttempt: the host gives its lease back and claims the same work again.
// - lateResult / settleCurrent: the host reports that the older attempt, or the
//   current one, completed.

import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import type {
  RecoveredHubStorage,
  SourcePosition,
} from "../../../packages/hub/src/storage/index.ts";
import { branch, fixture } from "../../design/hub-storage-fixture.ts";
import {
  initial,
  offerToRunner,
  runner,
} from "../../design/hub-storage-recovery-fixture.ts";
import type { StorageModule } from "../hub-replay/storage-world.ts";
import {
  type Action,
  INITIAL,
  type ModelState,
  modelStep,
} from "./expected.ts";
import { LogProcess, type RemoteLog } from "./log-client.ts";
import { OBLIGATION } from "./log-process.ts";

/** Grants, offers and leases outlive every quarantine a replay waits for. */
const LIFETIME_MS = 100_000_000;
const QUARANTINE_MS = 360_000;
/** The work order whose attempts a replay follows. */
const WORK = "recovered-work";

/** How storage refuses a log that ends early, or that lacks an entry inside. */
const INCOMPLETE = new Set(["history-gap", "invalid-anchor-evidence"]);

type Answer = { ok: boolean; code?: string };

/** What a replay shows after an action, in the model's terms. A paused Hub
    serves nothing, so only its stored and logged obligations are read. */
export interface Shown {
  accepted: boolean;
  logLen: number;
  dbLen: number;
  backupLen: number;
  paused: boolean;
  coordinator: number;
  serving?: { generation: number; attempt: number; settled: boolean };
}

/** The model's state as a replay must show it. Storage differs in two ways. It
    commits a recovery at once, so a paused Hub still holds only its backup. And
    each refused recovery has already used up a fence and a generation. */
export function expectedShown(
  accepted: boolean,
  state: ModelState,
  refusedRecoveries: number,
): Shown {
  const { logLen, backupLen, paused, attempt, settled } = state;
  return {
    accepted,
    logLen,
    dbLen: paused ? backupLen : state.dbLen,
    backupLen,
    paused,
    coordinator: state.coordinator + refusedRecoveries,
    ...(paused
      ? {}
      : {
          serving: {
            generation: state.generation + refusedRecoveries,
            attempt,
            settled,
          },
        }),
  };
}

interface Held {
  arrived: Promise<void>;
  release(): void;
}

/** A port that stops at one call until the test lets it go on. */
function gated(port: RemoteLog, call: "append" | "readPartitions") {
  let gate: { reached(): void; opened: Promise<void> } | undefined;
  const real = port[call] as (input: never) => Promise<never>;
  return {
    port: {
      ...port,
      async [call](input: never) {
        const { reached, opened } = gate ?? {};
        gate = undefined;
        reached?.();
        await opened;
        return real(input);
      },
    } as RemoteLog,
    hold(): Held {
      const arrived = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      gate = { reached: arrived.resolve, opened: opened.promise };
      return { arrived: arrived.promise, release: opened.resolve };
    },
  };
}

interface Recovery {
  result: ReturnType<StorageModule["recoverHubStorage"]>;
  release(): void;
  databasePath: string;
}

function databaseCount(path: string) {
  using db = new Database(path, { readonly: true });
  return Number(
    db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM control_request WHERE request_id LIKE ?",
      )
      .get(`${OBLIGATION}%`)?.n,
  );
}

export class RecoveryReplay {
  refusedRecoveries = 0;
  private nowMs = 200;
  private readonly files = fixture();
  private readonly module: StorageModule;
  private readonly hubs: RecoveredHubStorage[] = [];
  private hub: RecoveredHubStorage | undefined;
  private databasePath = this.files.config.databasePath;
  private readonly backupPath = join(this.files.dir, "backup.sqlite");
  private log!: LogProcess;
  private generation = 1;
  private inputs: SourcePosition[] = [];
  private attempt = 1;
  private sequence = 0;
  private copies = 0;
  private served = 0;
  private recovery: Recovery | undefined;
  private delayed: { answer: Promise<Answer>; release(): void } | undefined;
  private appends!: ReturnType<typeof gated>;

  private constructor(module: StorageModule) {
    this.module = module;
  }

  /** A serving Hub whose host holds attempt 1 of one work order. */
  static async start(module: StorageModule): Promise<RecoveryReplay> {
    const replay = new RecoveryReplay(module);
    try {
      await replay.open();
    } catch (error) {
      await replay.close();
      throw error;
    }
    return replay;
  }

  /** Tell the log's process to do what only a test may ask for. */
  async damage(call: "acceptStale" | "lose", ...args: unknown[]) {
    await this.log.ask(call, ...args);
  }

  obligations() {
    return this.log.obligations();
  }

  private async open() {
    const partitions = this.files.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all();
    this.log = await LogProcess.start(
      join(this.files.dir, "log.sqlite"),
      partitions.map(({ p }) => p),
    );
    this.appends = gated(this.log.port, "append");
    const opened = await this.recover(
      this.appends.port,
      "reconcile",
      this.databasePath,
    );
    assert(opened.ok, "the first Hub did not open");
    this.serve(opened.value);
    // The shared fixture enrolls the host and reads the source. The work it
    // offers allows one attempt, so the replay offers its own.
    await offerToRunner(opened.value, runner, LIFETIME_MS);
    const offered = this.files.db
      .query<{ payload: string }, []>("SELECT payload FROM offer")
      .get();
    this.inputs = JSON.parse(offered?.payload ?? "{}").inputs;
    await this.claim(opened.value);
    this.backup();
  }

  private serve(hub: RecoveredHubStorage) {
    this.hubs.push(hub);
    this.hub = hub;
  }

  private serving(): RecoveredHubStorage {
    assert(this.hub, "no Hub serves");
    return this.hub;
  }

  private async recover(
    port: RemoteLog,
    reason: "reconcile" | "restore",
    databasePath: string,
  ) {
    return this.module.recoverHubStorage(
      { ...this.files.config, databasePath },
      {
        log: port,
        coordinator: port,
        expectedFence: await this.log.coordinator(),
        reason,
        now: () => this.nowMs,
      },
    );
  }

  // -- actions ---------------------------------------------------------------

  async act(action: Action): Promise<Shown> {
    const answered = await this.actions[action]();
    return { accepted: answered, ...(await this.show()) };
  }

  private readonly actions: Record<Action, () => Promise<boolean> | boolean> = {
    record: () => this.record().then(({ ok }) => ok),
    backup: () => this.backup(),
    restore: () => this.restore(),
    replayLog: () => this.replayLog(),
    resume: () => this.resume(),
    startDelayedAppend: () => this.startDelayedAppend(),
    landDelayedAppend: () => this.landDelayedAppend(),
    newAttempt: () => this.newAttempt(),
    lateResult: () => this.report(this.attempt - 1),
    settleCurrent: () => this.report(this.attempt),
  };

  private async record(): Promise<Answer> {
    this.sequence += 1;
    return this.serving().recordWorkControl({
      action: "hold",
      requestId: `${OBLIGATION}${this.sequence}`,
      actor: "operator",
      revision: 1,
      target: "unrelated",
    });
  }

  private backup() {
    using db = new Database(this.databasePath);
    const next = this.nextCopy();
    db.query("VACUUM INTO ?").run(next);
    copyFileSync(next, this.backupPath);
    return true;
  }

  private nextCopy() {
    this.copies += 1;
    return join(this.files.dir, `copy-${this.copies}.sqlite`);
  }

  private async restore() {
    this.served = 0;
    await this.startRecovery();
    this.hub = undefined;
    return true;
  }

  /** Fence the running Hub and stop before the log is read. */
  private async startRecovery() {
    await this.log.ask("serve", this.served);
    const databasePath = this.nextCopy();
    copyFileSync(this.backupPath, databasePath);
    const { port, hold } = gated(this.appends.port, "readPartitions");
    const { arrived, release } = hold();
    const result = this.recover(port, "restore", databasePath);
    const early = await Promise.race([arrived, result]);
    assert(
      !early,
      `the recovery ended before it read the log: ${early && !early.ok ? early.code : "opened"}`,
    );
    this.recovery = { result, release, databasePath };
  }

  private async replayLog() {
    this.served += 1;
    await this.log.ask("serve", this.served);
    return true;
  }

  /** A refused recovery leaves the Hub closed, and another one starts. */
  private async resume() {
    assert(this.recovery, "no recovery is under way");
    const { result, release, databasePath } = this.recovery;
    this.recovery = undefined;
    release();
    const recovered = await result;
    if (!recovered.ok) {
      assert(INCOMPLETE.has(recovered.code), `stopped on ${recovered.code}`);
      this.refusedRecoveries += 1;
      await this.startRecovery();
      return false;
    }
    this.databasePath = databasePath;
    this.generation = this.stored().generation;
    this.serve(recovered.value);
    return true;
  }

  private async startDelayedAppend() {
    const { arrived, release } = this.appends.hold();
    const answer = this.record();
    await arrived;
    this.delayed = { answer, release };
    return true;
  }

  private async landDelayedAppend() {
    assert(this.delayed, "no append is under way");
    const { answer, release } = this.delayed;
    this.delayed = undefined;
    release();
    return (await answer).ok;
  }

  private async newAttempt() {
    const hub = this.serving();
    // Admissions stay closed for six minutes after a restore.
    if (hub.quarantine().active) this.nowMs += QUARANTINE_MS;
    accepted(
      await hub.releaseLease({
        ...this.binding(),
        leaseId: leaseOf(this.attempt),
        attempt: this.attempt,
        reason: "host-restarted",
        id: "release",
      }),
    );
    this.attempt += 1;
    await this.claim(hub);
    return true;
  }

  /** Offer the work to the host and let it claim its next attempt. */
  private async claim(hub: RecoveredHubStorage) {
    const { attempt } = this;
    const offerId = `offer-${attempt}`;
    accepted(
      await hub.recordWorkOffer({
        ...runner,
        workId: WORK,
        offerId,
        target: WORK,
        evidenceRevision: 1,
        evaluation: attempt,
        remaining: 2,
        expiresAtMs: LIFETIME_MS,
        targets: [branch],
        inputs: this.inputs,
      }),
    );
    accepted(
      await hub.claimWork({
        ...runner,
        ...this.binding(),
        id: `claim-${attempt}`,
        offerId,
        leaseId: leaseOf(attempt),
        expectedEvidenceRevision: 1,
        evaluationGeneration: attempt,
        expiresAtMs: LIFETIME_MS,
      }),
    );
  }

  private binding() {
    return {
      hostId: runner.hostId,
      workId: WORK,
      authorityGeneration: this.generation,
      nowMs: this.nowMs,
    };
  }

  /** Report that an attempt completed. Storage keeps a late report, so whether
      it settled anything is read from the attempt that is current. */
  private async report(attempt: number): Promise<boolean> {
    const before = this.settled();
    await this.serving().recordWorkResult({
      ...this.binding(),
      id: `result-${attempt}`,
      result: {
        idempotencyKey: `result-${attempt}`,
        workId: WORK,
        attempt,
        leaseId: leaseOf(attempt),
        resultKind: "terminal",
        outcome: "completed",
        evidenceRevision: 1,
        completedAtMs: this.nowMs,
      },
    });
    return !before && this.settled();
  }

  // -- reading back ----------------------------------------------------------

  private stored() {
    using db = new Database(this.databasePath, { readonly: true });
    const row = db
      .query<
        {
          generation: number;
          attempt: number;
          terminal: string | null;
        },
        []
      >(
        `SELECT r.generation,a.attempt_no AS attempt,a.terminal
         FROM attempt a JOIN instance_root r ON r.singleton=1
         ORDER BY a.attempt_no DESC LIMIT 1`,
      )
      .get();
    assert(row, "the Hub holds no attempt");
    return row;
  }

  private settled(): boolean {
    return this.stored().terminal === "completed";
  }

  private async show(): Promise<Omit<Shown, "accepted">> {
    const stored = this.recovery?.databasePath ?? this.databasePath;
    const { coordinatorFenceToken } = await this.log.coordinator();
    const { generation, attempt } = this.stored();
    const paused = !this.hub?.serving();
    return {
      logLen: (await this.log.obligations()).length,
      dbLen: databaseCount(stored),
      backupLen: databaseCount(this.backupPath),
      paused,
      // The first Hub took the fence after the one the log began with.
      coordinator: coordinatorFenceToken - initial.coordinatorFenceToken,
      ...(paused
        ? {}
        : { serving: { generation, attempt, settled: this.settled() } }),
    };
  }

  async close() {
    this.delayed?.release();
    this.recovery?.release();
    await Promise.allSettled([this.delayed?.answer, this.recovery?.result]);
    const last = await this.recovery?.result.catch(() => undefined);
    if (last?.ok) this.hubs.push(last.value);
    for (const hub of this.hubs) hub[Symbol.dispose]();
    await this.log?.stop();
    this.files[Symbol.dispose]();
  }
}

const leaseOf = (attempt: number) => `lease-${attempt}`;

function accepted(result: Answer) {
  assert(result.ok, `a setup call was refused: ${result.code}`);
}

export interface Difference {
  step: number;
  action: Action;
  expected: Shown;
  shown: Shown;
}

/** Replay a trace and return the first action whose outcome is not the
    model's, or nothing. */
export async function firstDifference(
  replay: RecoveryReplay,
  actions: readonly Action[],
): Promise<Difference | undefined> {
  let state = INITIAL;
  for (const [step, action] of actions.entries()) {
    const wanted = modelStep(state, action);
    const shown = await replay.act(action);
    const refused = replay.refusedRecoveries;
    const expected = expectedShown(wanted.accepted, wanted.state, refused);
    if (!Bun.deepEquals(shown, expected))
      return { step, action, expected, shown };
    state = wanted.state;
  }
  return undefined;
}
