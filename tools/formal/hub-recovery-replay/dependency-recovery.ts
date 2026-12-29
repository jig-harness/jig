// Replays the model of dependency recovery
// (formal/quint/hub/dependencyRecovery.qnt) through the real hold store.
//
// The expected state comes from the model's own rules, written out here without
// any production code. After each action the store must show the same hold, and
// every known success is delivered where the model refuses it: the hold must
// stay. Where the model and the code differ:
//
// - The model's `restart` opens a new recovery epoch. In the code only a restore
//   does. A plain restart keeps the epoch and raises the coordinator fence. Both
//   forms are replayed, and the fence stands for the model's epoch, because each
//   of them raises it by one.
// - The model keeps an inherited permit live. A restore reopens it at once, and
//   after a restart it stays in the record but belongs to a fence that is gone.
//   The replay compares whether a permit can still close the hold.
// - The model replaces a live permit. The store first lets it run out, so a
//   replacement also means that the earlier permit has expired.
import { strict as assert } from "node:assert";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createScriptedClock } from "../../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { instance, onPostgres } from "../../design/hub-storage-fixture.ts";
import { recoveryFixture } from "../../design/hub-storage-recovery-fixture.ts";
import { memoryScratchRoot } from "../../design/memory-scratch.ts";
import { openLocalRecoveryAnchor } from "../../packages/recovery-log/local-anchor.ts";
import {
  mutatedText,
  type Replacement,
} from "../hub-replay/mutated-storage.ts";
import * as production from "./hold-driver.ts";

/** One action of the model. A delivery names the permit of its success. */
export type Action =
  | "placeHold"
  | "grantLease"
  | "expireLease"
  | "restart"
  | "probeSucceeds"
  | { readonly deliver: number };

interface Success {
  readonly lease: number;
  readonly epoch: number;
}

export interface ModelState {
  readonly hold: boolean;
  readonly epoch: number;
  readonly lease: number;
  readonly leaseEpoch: number;
  readonly live: boolean;
  readonly successes: readonly Success[];
  readonly cleared: boolean;
}

export const INIT: ModelState = {
  hold: false,
  epoch: 1,
  lease: 0,
  leaseEpoch: 0,
  live: false,
  successes: [],
  cleared: false,
};

/** The model's `deliver`, for the success of one permit. */
function deliver(s: ModelState, lease: number): ModelState | undefined {
  if (!s.hold || !s.live || lease !== s.lease) return undefined;
  const known = s.successes.some(
    (success) => success.lease === lease && success.epoch === s.epoch,
  );
  return known ? { ...s, hold: false, cleared: true } : undefined;
}

/** The model's `probeSucceeds`: the success carries the epoch of its permit. */
function probeSucceeds(s: ModelState): ModelState | undefined {
  if (s.lease === 0 || !s.live) return undefined;
  const success = { lease: s.lease, epoch: s.leaseEpoch };
  const known = s.successes.some(
    ({ lease, epoch }) => lease === success.lease && epoch === success.epoch,
  );
  return known ? undefined : { ...s, successes: [...s.successes, success] };
}

const STEPS: Record<
  Extract<Action, string>,
  (s: ModelState) => ModelState | undefined
> = {
  placeHold: (s) => (s.hold || s.cleared ? undefined : { ...s, hold: true }),
  grantLease: (s) =>
    s.hold && s.lease < 3
      ? { ...s, lease: s.lease + 1, leaseEpoch: s.epoch, live: true }
      : undefined,
  expireLease: (s) => (s.live ? { ...s, live: false } : undefined),
  restart: (s) => (s.epoch < 2 ? { ...s, epoch: s.epoch + 1 } : undefined),
  probeSucceeds,
};

/** The model's next state, or undefined when the action is not enabled. */
export const step = (s: ModelState, action: Action): ModelState | undefined =>
  typeof action === "object" ? deliver(s, action.deliver) : STEPS[action](s);

const ACTIONS: readonly Action[] = [
  "placeHold",
  "grantLease",
  "expireLease",
  "restart",
  "probeSucceeds",
  { deliver: 1 },
  { deliver: 2 },
  { deliver: 3 },
];

/** Traces that together take every transition the model can make. Each is as
 * long as it can be before it would only repeat transitions. */
export function coveringTraces(): readonly (readonly Action[])[] {
  const seen = new Set<string>();
  const traces: Action[][] = [];
  const start: { state: ModelState; path: Action[] }[] = [
    { state: INIT, path: [] },
  ];
  for (let next = start.pop(); next; next = start.pop()) {
    let { state, path } = next;
    let fresh = false;
    for (;;) {
      const at = JSON.stringify(state);
      const open = ACTIONS.flatMap((action) => {
        const after = step(state, action);
        const edge = `${at} ${JSON.stringify(action)}`;
        return after && !seen.has(edge) ? [{ action, after, edge }] : [];
      });
      const [taken] = open;
      if (!taken) break;
      // Come back for the other transitions of this state.
      if (open.length > 1) start.push({ state, path });
      seen.add(taken.edge);
      fresh = true;
      state = taken.after;
      path = [...path, taken.action];
    }
    if (fresh) traces.push(path);
  }
  return traces;
}

/** How the code performs the model's `restart`. */
export type Restart = "restart" | "restore";

export interface Difference {
  /** The index of the action after which the store differed. */
  readonly at: number;
  /** The success whose delivery the model refuses, when one made the difference. */
  readonly delivered?: number;
  readonly expected: object;
  readonly stored: object;
}

type Driver = Pick<typeof production, "startOwner">;
type Owner = Awaited<ReturnType<Driver["startOwner"]>>;

/** What the store must show in a model state. */
function shown(state: ModelState, restart: Restart) {
  return {
    held: state.hold,
    lease: state.lease,
    current: state.hold && state.live && state.leaseEpoch === state.epoch,
    restarts: state.epoch - INIT.epoch,
    restores: restart === "restore" ? state.epoch - INIT.epoch : 0,
  };
}

export interface ReplayTemplate extends Disposable {
  readonly dir: string;
  readonly hubPath: string;
  readonly partitions: readonly string[];
}

export interface ReplayOptions {
  readonly template?: ReplayTemplate | undefined;
}

/** Build one clean SQLite Hub snapshot so repeated trace runs copy prepared
 * files instead of running migrations and VACUUM INTO on every trace. Returns
 * undefined on the PostgreSQL fixture (which maps databases instead of files). */
export function prepareReplayTemplate(
  postgres = onPostgres,
): ReplayTemplate | undefined {
  if (postgres) return undefined;
  // Logical crashes only, so nothing here has to reach a disk.
  const scratchRoot = memoryScratchRoot() ?? tmpdir();
  const dir = mkdtempSync(join(scratchRoot, "jig-dep-recovery-template-"));
  const hubPath = join(dir, "hub.sqlite");
  try {
    using f = recoveryFixture(scratchRoot);
    const partitions = f.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all()
      .map(({ p }) => p);
    f.db.query("VACUUM INTO ?").run(hubPath);
    if (!existsSync(hubPath)) {
      rmSync(dir, { recursive: true, force: true });
      return undefined;
    }
    return {
      dir,
      hubPath,
      partitions,
      [Symbol.dispose]() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function openTraceStore(
  template: ReplayTemplate | undefined,
  needBackup: boolean,
  createFixture: typeof recoveryFixture = recoveryFixture,
  postgres = onPostgres,
) {
  const scratchRoot = memoryScratchRoot() ?? tmpdir();
  if (!template || postgres || !existsSync(template.hubPath)) {
    const f = createFixture(scratchRoot);
    try {
      const backup = needBackup ? join(f.dir, "backup.sqlite") : undefined;
      if (backup) f.db.query("VACUUM INTO ?").run(backup);
      return {
        fixture: f,
        backup,
        [Symbol.dispose]: () => f[Symbol.dispose](),
      };
    } catch (error) {
      f[Symbol.dispose]();
      throw error;
    }
  }
  const dir = mkdtempSync(join(scratchRoot, "jig-dep-recovery-"));
  const databasePath = join(dir, "hub.sqlite");
  const anchorPath = join(dir, "anchor.sqlite");
  const backup = needBackup ? join(dir, "backup.sqlite") : undefined;
  try {
    copyFileSync(template.hubPath, databasePath);
    if (backup) copyFileSync(template.hubPath, backup);
    const anchor = openLocalRecoveryAnchor(anchorPath, {
      instanceId: instance.instanceId,
      partitions: template.partitions,
    });
    return {
      fixture: { config: { databasePath, instance }, anchor },
      backup,
      [Symbol.dispose]() {
        try {
          anchor[Symbol.dispose]();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Run one trace. Answers the first difference, or undefined when none. */
export async function replay(
  trace: readonly Action[],
  restart: Restart,
  driver: Driver = production,
  options: ReplayOptions = {},
): Promise<Difference | undefined> {
  // The backup is older than the hold and every permit, and is needed only when
  // a restore replays a restart step.
  const needBackup = restart === "restore" && trace.includes("restart");
  using store = openTraceStore(options.template, needBackup);
  const clock = createScriptedClock();
  using owners = new DisposableStack();
  let owner: Owner = owners.use(await driver.startOwner(store.fixture, clock));
  const { fence } = await owner.observe();
  const leases = new Map<
    number,
    production.HeldLease & { readonly issuer: Owner }
  >();

  async function act(action: Action) {
    if (typeof action === "object") return deliver(action.deliver);
    switch (action) {
      case "placeHold":
        return owner.placeHold();
      case "grantLease": {
        const lease = await owner.grantLease();
        leases.set(lease.claim.probeGeneration, { ...lease, issuer: owner });
        return;
      }
      case "expireLease": {
        const lease = leases.get(Math.max(...leases.keys()));
        if (lease) await owner.expireLease(lease);
        return;
      }
      case "restart": {
        if (restart === "restore")
          assert(store.backup, "restore requires a backup database");
        owner = owners.use(
          await driver.startOwner(
            store.fixture,
            clock,
            restart === "restore" && store.backup
              ? { databasePath: store.backup, reason: "restore" }
              : {},
          ),
        );
        return;
      }
      case "probeSucceeds":
        // The success is a message on its way. No store knows of it yet.
        return;
    }
  }

  /** The success reaches the process that probed and the one that serves. */
  async function deliver(lease: number) {
    const held = leases.get(lease);
    if (!held) return;
    if (held.issuer !== owner) await held.issuer.deliver(held);
    await owner.deliver(held);
  }

  async function difference(
    state: ModelState,
    at: number,
    delivered?: number,
  ): Promise<Difference | undefined> {
    const observed = await owner.observe();
    const stored = {
      held: observed.held,
      lease: observed.lease,
      current: observed.current,
      restarts: observed.fence - fence,
      restores: observed.recoveryEpoch,
    };
    const expected = shown(state, restart);
    return Bun.deepEquals(stored, expected)
      ? undefined
      : {
          at,
          ...(delivered === undefined ? {} : { delivered }),
          expected,
          stored,
        };
  }

  let state = INIT;
  for (const [at, action] of trace.entries()) {
    const after = step(state, action);
    assert(after, `the model refuses ${JSON.stringify(action)}`);
    await act(action);
    state = after;
    const differs = await difference(state, at);
    if (differs) return differs;
    for (const { lease } of state.successes) {
      if (step(state, { deliver: lease })) continue;
      await deliver(lease);
      const closed = await difference(state, at, lease);
      if (closed) return closed;
    }
  }
  return undefined;
}

export interface SeededFault {
  /** The fault of the model's rule, as `formal/hub/index.json` names it. */
  readonly id: string;
  readonly restart: Restart;
  readonly trace: readonly Action[];
  /** The success that must wrongly close the hold after the last action. */
  readonly delivered: number;
  readonly replacements: readonly Replacement[];
}

const BREAKER = "packages/hub/src/core/breaker.ts";
const GOVERNED = "packages/hub/src/core/governed-call.ts";
const OLD_SUCCESS: readonly Action[] = [
  "placeHold",
  "grantLease",
  "probeSucceeds",
  "restart",
];
/** The fence check of a settlement, broken. */
const ANY_FENCE: Replacement = {
  file: GOVERNED,
  find: "if (request.currentFence() !== claim.coordinatorFence)",
  replace: "if (false)",
};

/** The model's faults, each with the guard that the code has against it. */
export const SEEDED_FAULTS: readonly SeededFault[] = [
  {
    id: "old-success",
    restart: "restart",
    trace: OLD_SUCCESS,
    delivered: 1,
    replacements: [ANY_FENCE],
  },
  {
    // A restore has three guards: it reopens the inherited permit, the epoch
    // and the fence. The success closes the hold only without all of them.
    id: "old-success",
    restart: "restore",
    trace: OLD_SUCCESS,
    delivered: 1,
    replacements: [
      ANY_FENCE,
      {
        file: BREAKER,
        find: "    record.recoveryEpoch === claim.recoveryEpoch &&\n",
        replace: "",
      },
      {
        file: BREAKER,
        find: 'if (record.state !== "half-open" || record.probe === null) return moved;',
        replace: "if (record.probe !== undefined) return moved;",
      },
    ],
  },
  {
    id: "replaced-lease",
    restart: "restart",
    trace: ["placeHold", "grantLease", "probeSucceeds", "grantLease"],
    delivered: 1,
    replacements: [
      {
        file: BREAKER,
        find: "    record.probeGeneration === claim.probeGeneration &&\n",
        replace: "",
      },
    ],
  },
  {
    id: "expired-lease",
    restart: "restart",
    trace: ["placeHold", "grantLease", "probeSucceeds", "expireLease"],
    delivered: 1,
    replacements: [
      {
        file: BREAKER,
        find: "lease.coordinatorFence === claim.coordinatorFence &&\n    moment.nowMs < lease.expiresAtMs;",
        replace: "lease.coordinatorFence === claim.coordinatorFence;",
      },
    ],
  },
];

/** Run `use` with the driver and all its production code built again, with the
 * replacements applied. Each must match its file exactly once. */
export async function withBrokenGuard<Result>(
  root: string,
  replacements: readonly Replacement[],
  use: (driver: Driver) => Promise<Result>,
): Promise<Result> {
  const out = mkdtempSync(join(tmpdir(), "jig-broken-hold-"));
  const files = new Set(replacements.map(({ file }) => file));
  try {
    await Bun.build({
      throw: true,
      entrypoints: [join(import.meta.dir, "hold-driver.ts")],
      outdir: out,
      target: "bun",
      plugins: [
        {
          name: "break-guard",
          setup(build) {
            for (const file of files) {
              const path = resolve(root, file);
              build.onLoad(
                { filter: new RegExp(`${RegExp.escape(path)}$`) },
                async () => ({
                  contents: mutatedText(
                    file,
                    await Bun.file(path).text(),
                    replacements,
                  ),
                  loader: "ts",
                }),
              );
            }
          },
        },
      ],
    });
    return await use((await import(join(out, "hold-driver.js"))) as Driver);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
