/**
 * dispatch: the act lock given up around a launch's slow runtime call
 * (`act-yield.ts`), the slot reservations other ticks count meanwhile
 * (`act-reservations.ts`), and the observe locks a tick lends and takes
 * back (`tick-act-lock.ts`). Every lock and reservation is a real file in
 * a temporary state directory named explicitly, so nothing here changes the
 * environment.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Defect } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { actYield, refreshApply } from "../lib/act-yield.ts";
import {
  liveReservations,
  reserveSlot,
  unreserveSlot,
} from "../lib/act-reservations.ts";
import {
  type ApplyState,
  openedFor,
  openWithinBudget,
} from "../lib/actions/launch.ts";
import type { Slots } from "../lib/accounts.ts";
import { laneCapWait } from "../lib/actions/followup-lane.ts";
import { markActed } from "../lib/act-marks.ts";
import type { PendingRepository } from "../lib/apply-order.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import type { TickContext } from "../lib/tick-context.ts";
import { actLocks } from "../lib/tick-act-lock.ts";
import { REPOSITORY_LOCK_PREFIX } from "../lib/tick-locks.ts";
import type { Action, RepoReport, RepoTarget } from "../lib/types.ts";
import {
  type Lock,
  takeObserveLock,
  takeRepositoryLock,
  takeTickLock,
  type TickReceipt,
} from "../receipts.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "act-yield-"));
  roots.push(root);
  return root;
}

type Held = Exclude<Lock, { heldBy: string }>;

function held(lock: Lock): Held {
  if ("heldBy" in lock) throw new Error(`lock held by ${lock.heldBy}`);
  return lock;
}

const ACCOUNT = {
  name: "a",
  vendor: "claude",
  configDir: "/config/a",
  maxPerAccount: 1,
} as MachineAccount;

/** An apply state with one account of one slot, nothing held. */
function applyOn(root: string): ApplyState {
  return {
    root,
    records: [],
    table: [
      {
        account: ACCOUNT,
        held: 0,
        weight: { configured: 100, reason: "test" },
        wall: null,
        wallUnrecorded: false,
      },
    ],
  } as unknown as ApplyState;
}

/** A pending launch record another tick wrote. */
function otherRecord(root: string, id: string, repo: string): LaunchRecord {
  const record = {
    version: 1,
    id,
    token: "other-token",
    action: "rearm",
    repo,
    repoPath: "/elsewhere",
    pr: 3,
    account: "a",
    vendor: "claude",
    configDir: "/config/a",
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "",
    createdAt: "2026-12-07T12:00:00.000Z",
    workspace: { id: "ws-3", path: "/elsewhere/ws-3" },
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    credentialEnv: [],
  } as LaunchRecord;
  writeRecord(record, root);
  return record;
}

const tickLock = (root: string) => join(root, "tick.lock");

/** The yield over `root`'s real act lock, taken now. */
function yieldOver(root: string, run = "this-tick") {
  return actYield({
    held: held(takeTickLock(root)),
    take: () => takeTickLock(root),
    run,
    root,
    deadlineMs: currentMs() + 5_000,
    aborted: () => false,
  });
}

describe("a launch's slow runtime call", () => {
  it("runs without the act lock, which another tick takes and gives back meanwhile, and holds it again after", async () => {
    const root = tempRoot();
    const yielder = yieldOver(root);
    const state = applyOn(root);
    let tookMeanwhile = false;
    const answer = await yielder.outside(state, { slug: "o/a" }, async () => {
      expect(existsSync(tickLock(root))).toBe(false);
      // Another tick acts meanwhile: it takes the act lock and gives it back.
      const other = takeTickLock(root);
      tookMeanwhile = !("heldBy" in other);
      if (!("heldBy" in other)) other.release();
      return "launched";
    });
    expect(answer).toBe("launched");
    expect(tookMeanwhile).toBe(true);
    expect(existsSync(tickLock(root))).toBe(true);
    yielder.release();
    expect(existsSync(tickLock(root))).toBe(false);
  });

  it("holds an admitted launch's slot in a reservation while its workspace opens, and gives it back once the open is over", async () => {
    const root = tempRoot();
    const yielder = yieldOver(root);
    const state = applyOn(root);
    const admitting = {
      account: "a",
      kind: "drive" as const,
      repo: "o/a",
      target: "PR #9",
    };
    let during: ReturnType<typeof liveReservations>["live"] = [];
    await expect(
      yielder.outside(state, { slug: "o/a", admitting }, async () => {
        during = liveReservations(root).live;
        throw new Error("the workspace could not be opened");
      }),
    ).rejects.toThrow("the workspace could not be opened");
    expect(during.map((r) => [r.run, r.account, r.target])).toEqual([
      ["this-tick", "a", "PR #9"],
    ]);
    expect(liveReservations(root)).toEqual({ live: [], unread: [] });
    expect(existsSync(tickLock(root))).toBe(true);
    yielder.release();
  });

  it("ends the tick as a defect when the act lock cannot be taken back, and acts on nothing after", async () => {
    const root = tempRoot();
    const yielder = actYield({
      held: held(takeTickLock(root)),
      take: () => ({ heldBy: "a tick of an earlier version" }),
      run: "this-tick",
      root,
      deadlineMs: currentMs(),
      aborted: () => false,
    });
    const state = applyOn(root);
    await expect(
      yielder.outside(state, { slug: "o/a" }, async () => "sent"),
    ).rejects.toBeInstanceOf(Defect);
    expect(yielder.lost()).toContain("a tick of an earlier version");
    expect(() => yielder.check()).toThrow(Defect);
    let ran = false;
    await expect(
      yielder.outside(state, { slug: "o/a" }, async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(Defect);
    expect(ran).toBe(false);
  });
});

describe("a lock that cannot be read or written again", () => {
  it("stops the tick as a lost act lock, admits nothing more, and removes its reservation", async () => {
    const root = tempRoot();
    const yielder = actYield({
      held: held(takeTickLock(root)),
      take: () => {
        throw new Error("EMFILE: too many open files");
      },
      run: "this-tick",
      root,
      deadlineMs: currentMs() + 5_000,
      aborted: () => false,
    });
    const state = applyOn(root);
    const admitting = {
      account: "a",
      kind: "pickup" as const,
      repo: "o/a",
      target: "#5",
    };
    await expect(
      yielder.outside(state, { slug: "o/a", admitting }, async () => "opened"),
    ).rejects.toBeInstanceOf(Defect);
    expect(yielder.lost()).toContain("EMFILE");
    expect(state.halted).toContain("EMFILE");
    expect(liveReservations(root)).toEqual({ live: [], unread: [] });
  });
});

describe("another tick's launches, read again under the act lock", () => {
  it("count a reservation another tick holds against the account's slots, and give the slot back once it is gone", async () => {
    const root = tempRoot();
    const state = applyOn(root);
    const reservation = {
      id: "r-1",
      run: "other-tick",
      account: "a",
      kind: "pickup" as const,
      repo: "o/b",
      target: "#12",
    };
    expect(reserveSlot(root, reservation).ok).toBe(true);
    // The tick's own reservations are not another's.
    expect(
      reserveSlot(root, { ...reservation, id: "r-own", run: "this-tick" }).ok,
    ).toBe(true);
    expect([...(await refreshApply(state, "this-tick", root))]).toEqual([
      "o/b",
    ]);
    expect(state.table[0]?.held).toBe(1);
    // Read again: counted once.
    await refreshApply(state, "this-tick", root);
    expect(state.table[0]?.held).toBe(1);
    unreserveSlot(root, "r-1");
    await refreshApply(state, "this-tick", root);
    expect(state.table[0]?.held).toBe(0);
  });

  it("count a holding record another tick wrote, once, and name its repository", async () => {
    const root = tempRoot();
    const state = applyOn(root);
    otherRecord(root, "rec-1", "o/b");
    const changed = await refreshApply(state, "this-tick", root);
    expect([...changed]).toEqual(["o/b"]);
    expect(state.table[0]?.held).toBe(1);
    expect(state.records.map((r) => r.record.id)).toEqual(["rec-1"]);
    expect([...(await refreshApply(state, "this-tick", root))]).toEqual([]);
    expect(state.table[0]?.held).toBe(1);
  });
});

const reservedBy = (kind: "pickup" | "followup") => ({
  id: "r-1",
  run: "other-tick",
  account: "a",
  kind,
  repo: "o/b",
  target: "#12",
});

describe("another tick's reservation", () => {
  it("that does not read stops this tick's launches, and gives no counted slot back", async () => {
    const root = tempRoot();
    const state = applyOn(root);
    reserveSlot(root, reservedBy("pickup"));
    await refreshApply(state, "this-tick", root);
    expect(state.halted).toBeUndefined();
    writeFileSync(join(root, "reservations", "r-1.json"), "{");
    await refreshApply(state, "this-tick", root);
    expect(state.halted).toContain("the slot reservations do not read");
    expect(state.table[0]?.held).toBe(1);
  });

  it("in a directory that does not read stops this tick's launches", async () => {
    const root = tempRoot();
    const state = applyOn(root);
    writeFileSync(join(root, "reservations"), "not a directory");
    await refreshApply(state, "this-tick", root);
    expect(state.halted).toContain("the slot reservations do not read");
  });

  it("holds a place in the follow-ups' lane before its record is written", async () => {
    const root = tempRoot();
    const state = {
      ...applyOn(root),
      machine: { followupConcurrency: 1, unclaimedAfterMs: 60_000 },
    } as unknown as ApplyState;
    const sessions = { ok: true as const, source: "test", workspaces: [] };
    expect(laneCapWait(state, sessions, "o/a")).toBeNull();
    reserveSlot(root, reservedBy("followup"));
    await refreshApply(state, "this-tick", root);
    expect(laneCapWait(state, sessions, "o/a")).toContain("runs 1 follow-ups");
  });

  it("counts its pass's validation runs in the load's forecast until it is gone", async () => {
    const root = tempRoot();
    const validation = {
      admittedRuns: 0,
      measured: { kinds: { pickup: { runsPerPass: 3 } } },
    };
    const state = {
      ...applyOn(root),
      load: {
        validation,
        outstandingBytes: 0,
        accounts: { held: 0, capacity: 2 },
        reservations: [],
        settings: { reservations: { pickup: 1 } },
      },
    } as unknown as ApplyState;
    reserveSlot(root, reservedBy("pickup"));
    await refreshApply(state, "this-tick", root);
    expect(validation.admittedRuns).toBe(3);
    unreserveSlot(root, "r-1");
    await refreshApply(state, "this-tick", root);
    expect(validation.admittedRuns).toBe(0);
  });
});

describe("a reservation whose writer is gone", () => {
  it("holds nothing and is removed by the next reader", () => {
    const root = tempRoot();
    const dead = Bun.spawnSync(["true"]).pid;
    expect(
      reserveSlot(root, {
        id: "r-dead",
        run: "gone-tick",
        account: "a",
        kind: "drive",
        repo: "o/b",
        target: "PR #4",
      }).ok,
    ).toBe(true);
    // Rewrite it as the dead process's.
    const path = join(root, "reservations", "r-dead.json");
    const text = JSON.parse(readFileSync(path, "utf8"));
    text.holder = JSON.stringify({ ...JSON.parse(text.holder), pid: dead });
    writeFileSync(path, JSON.stringify(text));
    expect(liveReservations(root)).toEqual({ live: [], unread: [] });
    expect(readdirSync(join(root, "reservations"))).toEqual([]);
  });
});

describe("a workspace opened outside the act lock", () => {
  it("starts nothing when the read after the open halted the tick's launches", async () => {
    const root = tempRoot();
    const state = applyOn(root);
    const [slots] = state.table;
    const outcome = await openedFor(
      state,
      { stage: "pickup", target: "#5" } as Action,
      slots as Slots,
      (async () => {
        state.halted = "the slot reservations do not read";
        return { workspace: { id: "ws-5", path: "/ws-5" } };
      })(),
    );
    expect(outcome).toMatchObject({
      outcome: {
        outcome: "waits",
        detail: "the slot reservations do not read",
      },
    });
  });

  it("holds the steward's admitted slot in a reservation, though its workspace is opened as a notices card", async () => {
    const root = tempRoot();
    const yielder = yieldOver(root);
    const state = applyOn(root);
    let during: string[] = [];
    Object.assign(state, {
      actYield: yielder,
      admitting: {
        account: "a",
        kind: "steward",
        repo: "o/a",
        target: "the steward",
      },
      machine: { repositories: [] },
      runtime: {
        name: "process",
        openWorkspace: async () => {
          during = liveReservations(root).live.map((r) => r.target);
          return { ok: true, workspace: { id: "ws", path: "/ws" } };
        },
      },
    });
    await openWithinBudget(
      state,
      { slug: "o/a" } as RepoTarget,
      {
        notices: "jig-dispatch-steward",
        dispatched: { name: "steward", mark: "steward" },
      },
      false,
      false,
    );
    expect(during).toEqual(["the steward"]);
    yielder.release();
  });
});

/** A tick's act phase over two repositories, `o/a` launching and `o/b` waiting for its turn, with their observe locks taken in `root`. */
function twoRepositories(root: string) {
  const locks = new Map<string, Held>();
  for (const [path, slug] of [
    ["/repos/a", "o/a"],
    ["/repos/b", "o/b"],
  ] as const) {
    locks.set(path, held(takeObserveLock(path, root)));
    locks.set(
      `${REPOSITORY_LOCK_PREFIX}${slug}`,
      held(takeRepositoryLock(slug, root)),
    );
  }
  const state = applyOn(root);
  const reportB = { path: "/repos/b", slug: "o/b" } as RepoReport;
  const receipt = {
    repos: [{ path: "/repos/a", slug: "o/a" } as RepoReport, reportB],
  } as TickReceipt;
  const context = {
    options: { machine: null, repos: ["/repos/a", "/repos/b"] },
    startedMs: currentMs(),
    apply: state,
    pending: [] as PendingRepository[],
  } as unknown as TickContext;
  const seen: string[] = [];
  for (const path of ["/repos/a", "/repos/b"])
    context.pending.push({
      repo: path,
      apply: async (group) => {
        seen.push(`${path}:${group}`);
      },
      finish: async () => {
        seen.push(`${path}:finish`);
      },
    });
  const bound = actLocks({
    act: held(takeTickLock(root)),
    context,
    runId: "this-tick",
    receipt,
    locks,
    observed: new Map([
      ["/repos/a", { opened: { repo: { slug: "o/a" } } }],
      ["/repos/b", { opened: { repo: { slug: "o/b" } } }],
    ]),
    root,
  });
  return { locks, state, reportB, context, seen, bound };
}

const observeHeld = (root: string, path: string) => {
  const lock = takeObserveLock(path, root);
  if ("heldBy" in lock) return true;
  lock.release();
  return false;
};

describe("the observe locks of a tick's act phase", () => {
  it("lends a repository waiting for its turn while another's launch runs, takes it back after, and keeps the launching one's", async () => {
    const root = tempRoot();
    const { context, state, bound, reportB } = twoRepositories(root);
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    bound.yielder.lend(true);
    await bound.yielder.outside(state, { slug: "o/a" }, async () => {
      // A tick for o/b reads it now; o/a's stays held.
      expect(observeHeld(root, "/repos/b")).toBe(false);
      expect(observeHeld(root, "/repos/a")).toBe(true);
    });
    expect(observeHeld(root, "/repos/b")).toBe(true);
    expect(reportB.left).toBeUndefined();
    bound.yielder.release();
  });

  it("never lends a repository whose launch group is in progress, suspended for its turn", async () => {
    const root = tempRoot();
    const { context, state, bound } = twoRepositories(root);
    let resume: () => void = () => undefined;
    const suspended = new Promise<void>((go) => {
      resume = go;
    });
    const b = context.pending[1] as PendingRepository;
    b.apply = () => suspended;
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    bound.yielder.lend(true);
    const inFlight = context.pending[1]?.apply("background");
    await bound.yielder.outside(state, { slug: "o/a" }, async () => {
      expect(observeHeld(root, "/repos/b")).toBe(true);
    });
    resume();
    await inFlight;
    bound.yielder.release();
  });

  it("leaves the rest of a lent repository to the tick that took it meanwhile", async () => {
    const root = tempRoot();
    const { context, state, bound, reportB, seen } = twoRepositories(root);
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    bound.yielder.lend(true);
    let other: Held | null = null;
    await bound.yielder.outside(state, { slug: "o/a" }, async () => {
      other = held(takeObserveLock("/repos/b", root));
    });
    expect(reportB.left).toContain("another tick took it");
    for (const p of context.pending) {
      await p.apply("background");
      await p.finish();
    }
    expect(seen).toEqual(["/repos/a:background", "/repos/a:finish"]);
    (other as Held | null)?.release();
    bound.yielder.release();
  });

  it("leaves a lent repository another tick launched for meanwhile, though its locks are free again", async () => {
    const root = tempRoot();
    const { context, state, bound, reportB } = twoRepositories(root);
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    bound.yielder.lend(true);
    await bound.yielder.outside(state, { slug: "o/a" }, async () => {
      otherRecord(root, "rec-b", "o/b");
    });
    expect(reportB.left).toContain("launched for it");
    bound.yielder.release();
  });

  it("leaves a lent repository another tick acted on meanwhile, though it launched nothing for it", async () => {
    const root = tempRoot();
    const { context, state, bound, reportB } = twoRepositories(root);
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    bound.yielder.lend(true);
    await bound.yielder.outside(state, { slug: "o/a" }, async () => {
      markActed(root, "o/b", "other-tick");
    });
    expect(reportB.left).toContain("acted on it");
    bound.yielder.release();
  });

  it("stops a tick that cannot mark a repository before it acts, so a lender's mark never stands for it", async () => {
    const root = tempRoot();
    const { context, bound, locks } = twoRepositories(root);
    // A file where the marks' directory belongs: no mark can be written.
    writeFileSync(join(root, "acted"), "");
    await expect(bound.attach(context)).rejects.toBeInstanceOf(Defect);
    bound.yielder.release();
    for (const lock of locks.values()) lock.release();
  });

  it("gives up a repository's observe locks once its close is done", async () => {
    const root = tempRoot();
    const { context, bound, locks } = twoRepositories(root);
    await bound.attach(context);
    bound.scope(context, ["/repos/a", "/repos/b"]);
    const [a] = context.pending;
    await a?.finish();
    a?.done?.();
    expect(observeHeld(root, "/repos/a")).toBe(false);
    expect(locks.has(`${REPOSITORY_LOCK_PREFIX}o/a`)).toBe(false);
    expect(observeHeld(root, "/repos/b")).toBe(true);
    bound.yielder.release();
    for (const lock of locks.values()) lock.release();
  });
});
