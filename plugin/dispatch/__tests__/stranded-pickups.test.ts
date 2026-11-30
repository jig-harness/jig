/**
 * A pickup held only by a launch record of unknown process: past the
 * stranded-hold bound it raises one need naming the record and its clear
 * command (one per batch); a record whose processes are all proved gone on
 * this host reads as died, holds nothing, and its claimed item takes the
 * stalled-pickup path; one whose process runs, or cannot be judged, keeps
 * holding and its need says what to settle first.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { holdingRecords as slotHolders } from "../lib/accounts.ts";
import { PICKUP_GONE, witnessedState } from "../lib/launch-recovery.ts";
import { UNCONFIRMED_CLEANUP } from "../lib/launch-supervision.ts";
import { holds, type LaunchRecord, type ReadRecord } from "../lib/launches.ts";
import { type PickupInput, planPickups } from "../lib/plan-pickups.ts";
import type { PickupTree } from "../lib/pickup-tree.ts";
import type { Workspace } from "../lib/runtime/port.ts";
import { STRANDED_HOLD_MS } from "../lib/stranded-holds.ts";
import type {
  Action,
  ClaimedItem,
  DispatchSection,
  StalledRelaunch,
} from "../lib/types.ts";
import { SLUG } from "./fixtures.ts";

const NOW = parseMs("2026-11-30T16:52:00Z");
const HOUR = 3_600_000;
const PATH = "/work/w12";
const HEAD = "1".repeat(40);
const ID = "20261130T080959Z-aaaaaaaa";
const PAST = isoFromMs(NOW - STRANDED_HOLD_MS - 60_000);
const RECENT = isoFromMs(NOW - STRANDED_HOLD_MS + 60_000);
const ITEM: ClaimedItem = { key: "#12", title: "task", state: "In Progress" };
const SIBLING: ClaimedItem = {
  key: "#13",
  title: "sibling",
  state: "In Progress",
};
const PROCESS = {
  hostId: "h",
  host: "h",
  bootId: "b",
  pid: 41,
  start: "s",
  claimedAt: PAST,
};

const root = mkdtempSync(join(tmpdir(), "stranded-pickups-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Unknown = Extract<ReadRecord["state"], { kind: "unknown" }>;

/** The state a pickup whose wrapper died without a cleanup witness reads in before its processes are judged. */
const unconfirmed = (facts: Partial<Unknown> = {}): Unknown => ({
  kind: "unknown",
  reason: UNCONFIRMED_CLEANUP,
  process: PROCESS,
  ...facts,
});

/** A headless pickup record of #12 in `PATH`, launched at `createdAt`. */
function pickupRecord(fields: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    id: ID,
    token: "t",
    action: "pickup",
    repo: SLUG,
    item: "#12",
    pr: null,
    account: "work-a",
    headless: true,
    released: false,
    claimedItems: ["#12"],
    createdAt: PAST,
    workspace: { id: "w12", path: PATH },
    ...fields,
  } as unknown as LaunchRecord;
}

/** The record as a tick reads it: its state through the same witness rule `readLaunches` applies. */
function read(
  state: ReadRecord["state"],
  fields: Partial<LaunchRecord> = {},
): ReadRecord {
  const record = pickupRecord(fields);
  return {
    record,
    state: witnessedState(state, record, root),
    result: null,
  };
}

const unpushed = (): PickupTree => ({
  kind: "read",
  head: HEAD,
  unpushed: 1,
  uncommitted: 0,
});

const open: Workspace = {
  id: "w12",
  path: PATH,
  branch: "12-task",
  items: ["#12"],
  prs: [],
  agents: [],
  unverifiableTerminals: 0,
  comment: "",
  unread: null,
  name: "w12",
};

function input(
  launches: ReadRecord[],
  options: { relaunch?: StalledRelaunch; claimed?: ClaimedItem[] } = {},
): PickupInput {
  const claimed = options.claimed ?? [ITEM];
  return {
    slug: SLUG,
    section: {
      stalledAfterMs: HOUR / 2,
      blockedAfterMs: HOUR,
      stalledScope: "claimed",
      stalledRelaunch: options.relaunch ?? "finish-once",
    } as DispatchSection,
    pickups: [],
    claimed,
    sessions: { ok: true, source: "fake", workspaces: [open] },
    launches,
    idleSince: new Map(claimed.map((c) => [c.key, NOW - 2 * HOUR])),
    nowMs: NOW,
    trees: unpushed,
    rerunsHeld: null,
  };
}

const needs = (plan: ReturnType<typeof planPickups>): Action[] =>
  plan.actions.filter((a) => a.cause === "needs-person");
const relaunches = (plan: ReturnType<typeof planPickups>) =>
  plan.actions.filter((a) => a.relaunch !== undefined);
const stalls = (plan: ReturnType<typeof planPickups>) =>
  plan.actions.filter((a) => a.cause === "stalled");

describe("a pickup held only by a launch record of unknown process", () => {
  it("raises a need naming the record and its clear command once past the bound, and nothing within it", () => {
    const held = read(unconfirmed({ unjudged: true }));
    const plan = planPickups(input([held]));
    expect(needs(plan)).toEqual([
      expect.objectContaining({
        stage: "notify",
        target: "#12",
        cause: "needs-person",
        workspace: PATH,
        evidence: expect.objectContaining({
          record: ID,
          account: "work-a",
          heldSince: PAST,
          stage: "pickup",
        }),
      }),
    ]);
    const [need] = needs(plan);
    expect(need?.reason).toContain(`launch record ${ID}`);
    expect(need?.reason).toContain(`jig dispatch clear ${ID}`);
    expect(need?.notice?.acts).toEqual([`jig dispatch clear ${ID}`]);
    expect(need?.notice?.address).toBe(`pickup@${SLUG}#12`);
    expect(need?.notice?.text).toContain("Settle this first");
    // The item stays held: no relaunch, no stall.
    expect(relaunches(plan)).toEqual([]);
    expect(stalls(plan)).toEqual([]);
    expect(plan.quiet).toContainEqual(
      expect.objectContaining({ target: "#12", class: "claimed" }),
    );

    const young = read(unconfirmed({ unjudged: true }), {
      createdAt: RECENT,
    });
    expect(needs(planPickups(input([young])))).toEqual([]);
  });

  it("raises the need for an unclaimed item the record still holds", () => {
    const held = read(unconfirmed({ unjudged: true }));
    const plan = planPickups({
      ...input([held], { claimed: [] }),
      pickups: [
        {
          key: "#12",
          title: "task",
          url: `https://github.com/${SLUG}/issues/12`,
          state: "Todo",
          assignee: "factory",
          assignedBy: "maintainer",
          updatedAt: PAST,
        } as PickupInput["pickups"][number],
      ],
    });
    expect(needs(plan).map((a) => a.target)).toEqual(["#12"]);
    expect(plan.running.map((r) => r.target)).toEqual(["#12"]);
  });

  it("frees a record whose every process is proved gone: no session, no slot, and the claimed item reaches the stalled-pickup path", () => {
    const gone = read(unconfirmed());
    expect(gone.state).toEqual({
      kind: "died",
      reason: PICKUP_GONE,
      process: PROCESS,
    });
    expect(holds(gone.state)).toBe(false);
    expect(slotHolders([gone]).size).toBe(0);

    const plan = planPickups(input([gone]));
    expect(needs(plan)).toEqual([]);
    expect(plan.quiet).not.toContainEqual(
      expect.objectContaining({ class: "claimed" }),
    );
    expect(relaunches(plan)).toEqual([
      expect.objectContaining({
        stage: "pickup",
        target: "#12",
        relaunch: expect.objectContaining({ record: ID, head: HEAD }),
      }),
    ]);

    const never = planPickups(input([gone], { relaunch: "never" }));
    expect(relaunches(never)).toEqual([]);
    expect(stalls(never).map((a) => a.target)).toEqual(["#12"]);
  });

  it.each([
    ["whose supervised process is alive", { liveProcess: PROCESS }],
    ["whose processes cannot be judged", { unjudged: true as const }],
  ])(
    "neither relaunches nor frees a record %s, and its need says what to settle first",
    (_, facts) => {
      const held = read(unconfirmed(facts));
      expect(held.state.kind).toBe("unknown");
      expect(holds(held.state)).toBe(true);
      expect(slotHolders([held]).size).toBe(1);
      const plan = planPickups(input([held]));
      expect(relaunches(plan)).toEqual([]);
      expect(stalls(plan)).toEqual([]);
      const [need] = needs(plan);
      expect(need?.evidence.blocked).toEqual(expect.any(String));
      expect(need?.notice?.text).toContain("Settle this first");
    },
  );

  it("keeps a drive's record of unknown process held: only a pickup's reads as died", () => {
    const record = pickupRecord({ action: "rearm", pr: 7, item: null });
    expect(witnessedState(unconfirmed(), record, root).kind).toBe("unknown");
  });

  it("raises one need on a batch, not one per member", () => {
    const batch = read(unconfirmed({ unjudged: true }), {
      batchItems: [
        { key: "#12", person: "maintainer" },
        { key: "#13", person: "maintainer" },
      ],
      claimedItems: ["#12", "#13"],
    });
    const plan = planPickups(input([batch], { claimed: [ITEM, SIBLING] }));
    expect(needs(plan)).toEqual([
      expect.objectContaining({
        target: "#12",
        evidence: expect.objectContaining({ record: ID, batch: "#12, #13" }),
      }),
    ]);
  });

  it("raises the stranded need, not a double claim, when two unknown records hold one item", () => {
    const a = read(unconfirmed({ unjudged: true }), {
      id: "20261130T080959Z-aaaaaaaa",
    });
    const b = read(unconfirmed({ unjudged: true }), {
      id: "20261130T081000Z-bbbbbbbb",
      createdAt: isoFromMs(NOW - STRANDED_HOLD_MS - 30_000),
    });
    const plan = planPickups(input([a, b]));
    expect(plan.actions.some((x) => x.cause === "double-claim")).toBe(false);
    expect(needs(plan)).toEqual([
      expect.objectContaining({
        evidence: expect.objectContaining({
          record: "20261130T081000Z-bbbbbbbb",
        }),
      }),
    ]);
  });

  it("lists every batch member in the need's items, so an ask for any member finds it", () => {
    const batch = read(unconfirmed({ unjudged: true }), {
      batchItems: [
        { key: "#12", person: "maintainer" },
        { key: "#13", person: "maintainer" },
      ],
      claimedItems: ["#12", "#13"],
    });
    const plan = planPickups(input([batch], { claimed: [ITEM, SIBLING] }));
    expect(needs(plan)[0]?.evidence.items).toBe("#12 #13");
  });
});
