/** Dispatch admission reserves worker-slot headroom and counts live worker leases on shared accounts. */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockIdentity } from "../../shared/liveness.ts";
import { parseMs } from "../../shared/time.ts";
import {
  type WorkerLease,
  workerLeasesDirectory,
} from "../../shared/worker-leases.ts";
import {
  admitRearm,
  admitTakeover,
  effectiveAccountWeight,
  hasFullAccount,
  refreshWalls,
  type Slots,
  slotTable,
} from "../lib/accounts.ts";
import { takesPickup } from "../lib/tick-trackers.ts";
import { weightReport } from "../lib/account-report.ts";
import { accountsReading } from "../lib/load.ts";
import {
  parseMachineConfigText,
  type MachineAccount,
} from "../lib/machine-config.ts";
import { accountsOf } from "../lib/tick-line.ts";
import type { ReadRecord } from "../lib/launches.ts";
import { NOW, record } from "./line-fixtures.ts";

const nowMs = parseMs(NOW);
const roots: string[] = [];
const PASS = {
  kind: "pass",
  deadlineSec: 5400,
  codex: { on: false, why: "test" },
} as const;
const WALL_BACKOFF_MS = 3_600_000;

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-worker-reserve-"));
  roots.push(root);
  return root;
}

function account(fields: Partial<MachineAccount> = {}): MachineAccount {
  return {
    name: "work",
    vendor: "claude",
    configDir: "/config/work",
    identity: "work@example.invalid",
    maxPerAccount: 4,
    ...fields,
  };
}

function lease(
  workerRoot: string,
  id: string,
  accountName = "work",
  holder = lockIdentity(process.pid),
): string {
  const dir = workerLeasesDirectory(workerRoot);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  const entry: WorkerLease = {
    version: 1,
    id,
    run_id: "run",
    brief_id: id,
    role: "scout",
    account: accountName,
    acquired_at: NOW,
    holder,
  };
  writeFileSync(path, JSON.stringify(entry));
  return path;
}

function table(
  accounts: MachineAccount[],
  records: ReadRecord[] = [],
  workerRoot?: string | null,
) {
  return slotTable(
    accounts,
    records,
    nowMs,
    scratch(),
    undefined,
    [],
    WALL_BACKOFF_MS,
    workerRoot ?? null,
  );
}

function holding(
  id: string,
  accountName = "work",
  configDir = "/config/work",
): ReadRecord {
  return record({ id, account: accountName, configDir });
}

function ended(read: ReadRecord): ReadRecord {
  return record(read.record, {
    kind: "ended",
    exit: { at: NOW, code: 0, signal: null },
    process: {
      hostId: "",
      host: "h",
      bootId: "b",
      pid: 1,
      start: "s",
      claimedAt: NOW,
    },
  });
}

function only(slots: readonly Slots[]): Slots {
  const [first] = slots;
  if (first === undefined) throw new Error("the table has no account");
  return first;
}

describe("reserve_for_workers", () => {
  const subscription = `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    max_per_account: 4
    reserve_for_workers: 2
`;
  const provider = `credential_command: [op, read, --no-newline]
accounts:
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Jig/router/credential
    spend_cap: {daily: "20.00"}
    max_per_account: 4
    reserve_for_workers: 2
`;

  it("accepts a reservation on a subscription and a provider account", () => {
    const read = parseMachineConfigText(subscription, "/machine/dispatch.yaml");
    expect(read.ok && read.value.accounts[0]?.reserveForWorkers).toBe(2);
    const paid = parseMachineConfigText(provider, "/machine/dispatch.yaml");
    expect(paid.ok && paid.value.accounts[0]?.reserveForWorkers).toBe(2);
  });

  for (const [value, max] of [
    [-1, 4],
    ['"2"', 4],
    [2.5, 4],
    [null, 4],
    [3, 2],
  ] as const) {
    it(`refuses reserve_for_workers ${String(value)} with max_per_account ${max}`, () => {
      const read = parseMachineConfigText(
        `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    max_per_account: ${max}
    reserve_for_workers: ${String(value)}
`,
        "/machine/dispatch.yaml",
      );
      expect(read.ok).toBe(false);
      if (!read.ok)
        expect(read.failure.reason).toContain("reserve_for_workers");
    });
  }

  it("still refuses an unknown key beside the reservation", () => {
    const read = parseMachineConfigText(
      subscription.replace(
        "reserve_for_workers: 2",
        "reserve_for_workers: 2\n    reserve_for_worker: 1",
      ),
      "/machine/dispatch.yaml",
    );
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.reason).toContain("reserve_for_worker");
  });
});

describe("dispatch admission with worker slots", () => {
  it("counts active worker leases and leaves a dead one alone", () => {
    const workerRoot = scratch();
    lease(workerRoot, "one");
    lease(workerRoot, "two");
    const dead = lease(workerRoot, "dead", "work", {
      ...lockIdentity(process.pid),
      pid: 999_999_999,
    });
    const [slots] = table([account()], [], workerRoot);
    expect(slots?.workerHeld).toBe(2);
    expect(slots?.workerLeasesUnread).toBeUndefined();
    expect(existsSync(dead)).toBe(true);
  });

  it("fails closed when a lease file cannot be read", () => {
    const workerRoot = scratch();
    lease(workerRoot, "one");
    mkdirSync(workerLeasesDirectory(workerRoot), { recursive: true });
    writeFileSync(join(workerLeasesDirectory(workerRoot), "broken.json"), "{}");
    const [slots] = table([account()], [], workerRoot);
    if (slots === undefined) throw new Error("table has no account");
    expect(slots.workerHeld).toBeUndefined();
    expect(slots.workerLeasesUnread).toContain("malformed");
    expect(effectiveAccountWeight(slots)).toBe(0);
    const report = weightReport(slots);
    expect(report.effective).toBe(0);
    expect(report.reason).toContain("worker leases");
    const admission = admitRearm([slots], null, PASS);
    expect("waits" in admission && admission.waits).toContain("worker leases");
    expect(takesPickup(slots)).toBe(false);
  });

  it("fails closed when the leases directory cannot be read", () => {
    const workerRoot = scratch();
    writeFileSync(workerLeasesDirectory(workerRoot), "not a directory");
    const [slots] = table([account()], [], workerRoot);
    expect(slots?.workerHeld).toBeUndefined();
    expect(slots?.workerLeasesUnread).toContain(
      "worker leases directory could not be read",
    );
  });

  it("stops at max_per_account - reserve_for_workers", () => {
    const reserved = account({ reserveForWorkers: 2 });
    const empty = table([reserved]);
    expect(admitRearm(empty, null, PASS)).toHaveProperty("admitted");

    const one = table([reserved], [holding("one")]);
    expect(admitRearm(one, null, PASS)).toHaveProperty("admitted");

    const full = table(
      [reserved],
      [holding("one"), holding("two", "work", "/config/work")],
    );
    const admission = admitRearm(full, null, PASS);
    expect(admission).toHaveProperty("waits");
    if ("waits" in admission) {
      expect(admission.waits).toContain("2 reserved for workers");
      expect(admission.waits).toContain("2/2");
    }
    expect(hasFullAccount(full, PASS, new Set())).toBe(true);
    expect(effectiveAccountWeight(only(full))).toBe(0);
  });

  it("admits one more below the worker leases, then waits on them", () => {
    const workerRoot = scratch();
    lease(workerRoot, "one");
    const reserved = account({ reserveForWorkers: 2 });
    const table1 = table([reserved], [holding("one")], workerRoot);
    expect(effectiveAccountWeight(only(table1))).toBe(100);
    expect(admitRearm(table1, null, PASS)).toHaveProperty("admitted");

    const table2 = table(
      [reserved],
      [holding("one"), holding("two", "work", "/config/work")],
      workerRoot,
    );
    const admission = admitRearm(table2, null, PASS);
    expect(admission).toHaveProperty("waits");
    if ("waits" in admission)
      expect(admission.waits).toContain("1 held by workers");
  });

  it("counts worker leases against the total without a reservation", () => {
    const workerRoot = scratch();
    lease(workerRoot, "one");
    lease(workerRoot, "two");
    const plain = account();
    expect(
      admitRearm(table([plain], [holding("one")], workerRoot), null, PASS),
    ).toHaveProperty("admitted");

    const held = [holding("one"), holding("two", "work", "/config/work")];
    const full = table([plain], held, workerRoot);
    const admission = admitRearm(full, null, PASS);
    expect(admission).toHaveProperty("waits");
    if ("waits" in admission)
      expect(admission.waits).toContain("held by workers");
    expect(weightReport(only(full)).reason).toContain(
      "worker leases hold 2 of its 4 slots",
    );
  });

  it("admits a slot-sharing takeover at the ceiling and waits otherwise", () => {
    const reserved = account({ reserveForWorkers: 2 });
    const replaced = holding("one");
    const full = table(
      [reserved],
      [replaced, holding("two", "work", "/config/work")],
    );
    expect(
      admitTakeover(full, replaced, 5400, { on: false, why: "test" }),
    ).toHaveProperty("admitted");
    const given = ended(replaced);
    const admission = admitTakeover(full, given, 5400, {
      on: false,
      why: "test",
    });
    expect(admission).toHaveProperty("waits");
    if ("waits" in admission) expect(admission.waits).toContain("no free slot");
  });

  it("counts a reserved account's dispatch cap as its capacity", () => {
    const reserved = account({ reserveForWorkers: 2 });
    const reading = accountsReading(
      [{ account: reserved, held: 1, wall: null, wallUnrecorded: false }],
      [],
    );
    expect(reading).toEqual({ held: 1, capacity: 2 });
    const closed = accountsReading(
      [
        {
          account: account({ reserveForWorkers: 4 }),
          held: 0,
          wall: null,
          wallUnrecorded: false,
        },
      ],
      [],
    );
    expect(closed.capacity).toBe(0);
  });

  it("counts worker leases beyond an account's reserve against the gauge", () => {
    // An unreserved account with live worker leases reads the slots they
    // take, so the last free one is not spent on a stale count.
    expect(
      accountsReading(
        [
          {
            account: account(),
            held: 0,
            workerHeld: 3,
            wall: null,
            wallUnrecorded: false,
          },
        ],
        [],
      ),
    ).toEqual({ held: 3, capacity: 4 });
    // A lease inside the reserve takes a slot kept for workers, not one of
    // dispatch's.
    expect(
      accountsReading(
        [
          {
            account: account({ reserveForWorkers: 2 }),
            held: 0,
            workerHeld: 1,
            wall: null,
            wallUnrecorded: false,
          },
        ],
        [],
      ),
    ).toEqual({ held: 0, capacity: 2 });
    // A lease beyond the reserve takes a slot dispatch may fill.
    expect(
      accountsReading(
        [
          {
            account: account({ reserveForWorkers: 2 }),
            held: 1,
            workerHeld: 3,
            wall: null,
            wallUnrecorded: false,
          },
        ],
        [],
      ),
    ).toEqual({ held: 2, capacity: 2 });
  });

  it("re-reads worker leases before a launch decision", () => {
    const workerRoot = scratch();
    const root = scratch();
    const records = [holding("one")];
    const built = slotTable(
      [account()],
      records,
      nowMs,
      root,
      undefined,
      [],
      WALL_BACKOFF_MS,
      workerRoot,
    );
    expect(admitRearm(built, null, PASS)).toHaveProperty("admitted");
    // A worker acquires leases after the table was built.
    lease(workerRoot, "w1");
    lease(workerRoot, "w2");
    lease(workerRoot, "w3");
    refreshWalls(built, records, nowMs, root, WALL_BACKOFF_MS, workerRoot);
    const admission = admitRearm(built, null, PASS);
    expect(admission).toHaveProperty("waits");
    if ("waits" in admission)
      expect(admission.waits).toContain("held by workers");
  });

  it("shows the reservation and worker slots on the line", () => {
    const read = parseMachineConfigText(
      `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    max_per_account: 4
    reserve_for_workers: 2
`,
      "/machine/dispatch.yaml",
    );
    if (!read.ok) throw new Error(read.failure.reason);
    const workerRoot = scratch();
    lease(workerRoot, "one");
    const [shown] = accountsOf(
      read.value,
      [holding("one")],
      nowMs,
      { on: false, why: "test" },
      undefined,
      [],
      scratch(),
      workerRoot,
    );
    expect(shown).toMatchObject({
      name: "work",
      reserveForWorkers: 2,
      cap: 4,
      dispatchHeld: 1,
      workerHeld: 1,
    });
  });

  it("carries the lease reading's reason onto the line", () => {
    const read = parseMachineConfigText(
      `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    max_per_account: 4
`,
      "/machine/dispatch.yaml",
    );
    if (!read.ok) throw new Error(read.failure.reason);
    const workerRoot = scratch();
    const dir = workerLeasesDirectory(workerRoot);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "broken.json"), "not a lease");
    const [shown] = accountsOf(
      read.value,
      [],
      nowMs,
      { on: false, why: "test" },
      undefined,
      [],
      scratch(),
      workerRoot,
    );
    expect(shown?.workerLeasesUnread).toContain("malformed");
    expect(shown?.workerHeld).toBeUndefined();
  });
});
