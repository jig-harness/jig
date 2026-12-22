import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { encodeIdentity, ownIdentity } from "../../plugin/shared/liveness.ts";
import { log } from "../../plugin/shared/log.ts";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  expectSpawnExited,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { failed, ok } from "../../plugin/shared/outcome.ts";
import {
  ledgerReport,
  recordCall,
  withLedgerPath,
  withLedgerWriter,
  withOperation,
} from "../../plugin/shared/outbound/ledger.ts";
import {
  daySpend,
  launchPass,
} from "../../packages/harness/src/shared/outbound/provider-budget.ts";
import { capDay } from "../../packages/harness/src/shared/outbound/provider-money.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import { sha256 } from "./canonical.ts";
import { CEILINGS } from "./contract.ts";
import { settled } from "./pilot/test-pilot.ts";
import { currentAuthority, type Authority } from "./grants.ts";
import {
  type Attempts,
  type AttemptState,
  beginCheck,
  chargeFor,
  closeReservations,
  type CaseKey,
  eraseResponses,
  findAttempt,
  markSending,
  openAttempts,
  procedureMicros,
  reconcile,
  recordOutcome,
  recover,
  releaseAttempt,
  reserveJudge,
  settleJudge,
  worstCharge,
} from "./spend.ts";
import { INSTANCE, REPOSITORY, type TestHost, testHost } from "./test-host.ts";

const MANIFEST = "a".repeat(64);
const WORST = 100_000;

let host: TestHost;
let store: Attempts;
let authority: Authority;

beforeEach(() => {
  host = testHost();
  const opened = openAttempts(host.store);
  if (!opened.ok) throw new Error(opened.failure.reason);
  store = opened.value;
  const read = currentAuthority(host.request, host.sources);
  if (!read.ok) throw new Error(read.failure.reason);
  authority = read.value;
});
afterEach(() => host.cleanup());

/** Run `body` on this test's own ledger, never the machine's. */
const here = <T>(body: () => T): T => withLedgerPath(host.ledger, body);

const key = (name = "T"): CaseKey => ({
  study: "pilot",
  instance: INSTANCE,
  case: name,
});

const reserve = (
  name = "T",
  over: { worst?: number; limits?: Partial<Authority["limits"]> } = {},
) =>
  here(() =>
    reserveJudge(store, key(name), MANIFEST, {
      repository: REPOSITORY,
      route: authority.route,
      limits: { ...authority.limits, ...over.limits },
      worstMicros: over.worst ?? WORST,
    }),
  );

function reserved(
  name = "T",
  over: Parameters<typeof reserve>[1] = {},
): string {
  const launch = reserve(name, over);
  if (!launch.ok) throw new Error(launch.failure.reason);
  return launch.value;
}

const code = (outcome: ReturnType<typeof reserve>): string =>
  outcome.ok ? "admitted" : outcome.failure.code;

const judged = (name = "T") => findAttempt(store, key(name), "judge");

/** The attempt's shared-closure marker, read straight from the attempt store. */
const held = (launch: string): number | null =>
  (
    store.db.query("SELECT held FROM attempt WHERE launch = ?").get(launch) as {
      held: number;
    } | null
  )?.held ?? null;

/** What the shared budget counts against the account's day. */
const shared = () =>
  daySpend(
    authority.route.identity,
    capDay(currentMs(), authority.route.cap.zone),
    host.ledger,
  );

/** The micro-dollar rows the cost ledger holds. */
const ledgerRows = () =>
  ledgerReport({ path: host.ledger }).rows.filter(
    (row) => row.unit === "micro-dollars",
  );

describe("the worst a request can cost", () => {
  const route = () => authority.route;

  test("takes a token for every byte sent and all that may be generated, each side rounded up", () => {
    const worst = worstCharge(1_001, route(), {
      ...CEILINGS,
      outputTokens: 7,
    });
    expect(worst).toEqual({ ok: true, value: 1_001 * 4 + 7 * 20 });
    const fine = { ...route(), price: { input: 1, output: 1_000_001 } };
    expect(worstCharge(1, fine, { ...CEILINGS, outputTokens: 1 })).toEqual({
      ok: true,
      value: 1 + 2,
    });
  });

  test("is refused over the input limit, over the account's cap of one launch, and where it cannot be counted", () => {
    const limits = { ...CEILINGS, inputTokens: 100 };
    expect(worstCharge(100, route(), limits).ok).toBe(true);
    expect(worstCharge(101, route(), limits)).toMatchObject({
      failure: { code: "too-large" },
    });
    const capped = { ...route(), cap: { ...route().cap, perRun: 80_399 } };
    expect(worstCharge(100, capped, limits)).toMatchObject({
      failure: { code: "unaffordable" },
    });
    const endless = {
      ...route(),
      price: { input: Number.MAX_SAFE_INTEGER, output: 1 },
    };
    expect(worstCharge(100, endless, limits)).toMatchObject({
      failure: { code: "unaffordable" },
    });
  });
});

describe("an attempt", () => {
  test("is held in the procedure's total and in the shared budget before it may send", () => {
    const launch = reserved();
    expect(judged()).toMatchObject({
      launch,
      state: "reserved",
      manifest: MANIFEST,
      reservedMicros: WORST,
      chargedMicros: null,
    });
    expect(procedureMicros(store, key())).toBe(WORST);
    expect(shared()).toMatchObject({ runningMicros: WORST, spentMicros: 0 });
  });

  test("sends once, and only from its reservation", () => {
    const launch = reserved();
    expect(markSending(store, launch)).toBe(true);
    expect(judged()?.state).toBe("sending");
    expect(markSending(store, launch)).toBe(false);
    expect(markSending(store, "another")).toBe(false);
  });

  test("is priced from reported usage, in the total, the shared budget and the ledger alike", () => {
    const launch = reserved();
    markSending(store, launch);
    const usage = { inputTokens: 1_000, outputTokens: 300 };
    expect(here(() => settleJudge(store, launch, usage))).toBe(true);
    expect(chargeFor(store, key())).toEqual({
      state: "settled",
      micros: 10_000,
    });
    expect(judged()).toMatchObject({
      state: "settled",
      chargedMicros: 10_000,
      inputTokens: 1_000,
      outputTokens: 300,
    });
    expect(procedureMicros(store, key())).toBe(10_000);
    expect(shared()).toMatchObject({
      runningMicros: 0,
      spentMicros: 10_000,
      retainedMicros: 0,
    });
    expect(ledgerRows()).toMatchObject([
      { system: "model-provider:anthropic", requests: 1, cost: 10_000 },
    ]);
  });

  test("with no reported usage keeps its whole reservation everywhere", () => {
    const launch = reserved();
    markSending(store, launch);
    expect(here(() => settleJudge(store, launch, null))).toBe(true);
    expect(chargeFor(store, key())).toEqual({
      state: "unresolved",
      reservedMicros: WORST,
    });
    expect(judged()).toMatchObject({ state: "unknown", chargedMicros: null });
    expect(procedureMicros(store, key())).toBe(WORST);
    expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: WORST });
    expect(ledgerRows()).toMatchObject([{ requests: 1, unknownCost: 1 }]);
  });

  test("that never left gives everything back, and may be made again", () => {
    const launch = reserved();
    markSending(store, launch);
    here(() => releaseAttempt(store, launch, "cancelled"));
    expect(judged()).toBeNull();
    expect(chargeFor(store, key())).toEqual({ state: "none" });
    expect(procedureMicros(store, key())).toBe(0);
    expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: 0 });
    expect(ledgerRows()).toEqual([]);
    expect(reserved()).not.toBe(launch);
  });

  test("erases the responses of one study once, keeping its attempts, digests and charges", () => {
    const begun = beginCheck(store, key(), MANIFEST, authority.limits);
    if (!begun.ok) throw new Error(begun.failure.reason);
    const text = JSON.stringify({
      version: 1,
      case: "T",
      status: "complete",
      findings: [],
    });
    const digest = sha256(text);
    settled(
      recordOutcome(store, begun.value, ok({ text, digest, redactions: 1 })),
    );
    const launch = reserved();
    markSending(store, launch);
    here(() =>
      settleJudge(store, launch, { inputTokens: 1_000, outputTokens: 300 }),
    );
    recordOutcome(store, launch, ok({ text, digest, redactions: 0 }));
    const other = { ...key("U"), study: "another" };
    const otherBegun = beginCheck(store, other, MANIFEST, authority.limits);
    if (!otherBegun.ok) throw new Error(otherBegun.failure.reason);
    recordOutcome(store, otherBegun.value, ok({ text, digest, redactions: 0 }));
    expect(eraseResponses(store, "pilot")).toEqual({
      ok: true,
      value: { erased: 2, walTruncated: true },
    });
    expect(eraseResponses(store, "pilot")).toEqual({
      ok: true,
      value: { erased: 0, walTruncated: true },
    });
    expect(findAttempt(store, key(), "check")).toMatchObject({
      state: "settled",
      response: null,
      responseDigest: digest,
    });
    expect(findAttempt(store, key(), "judge")).toMatchObject({
      state: "settled",
      chargedMicros: 10_000,
      response: null,
      responseDigest: digest,
    });
    expect(findAttempt(store, other, "check")?.response?.text).toBe(text);
    expect(procedureMicros(store, key())).toBe(10_000);
    expect(code(reserve())).toBe("already-attempted");
  });

  test("reports an incomplete erase while another connection holds the log, and clears it on the next", () => {
    const begun = beginCheck(store, key(), MANIFEST, authority.limits);
    if (!begun.ok) throw new Error(begun.failure.reason);
    const text = "a response whose text must leave the log";
    const digest = sha256(text);
    recordOutcome(store, begun.value, ok({ text, digest, redactions: 0 }));
    // A reader that started before the erase keeps the log from being truncated.
    const reader = new Database(host.store);
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM attempt").get();
    expect(eraseResponses(store, "pilot")).toEqual({
      ok: true,
      value: { erased: 1, walTruncated: false },
    });
    expect(findAttempt(store, key(), "check")?.response).toBeNull();
    reader.run("COMMIT");
    reader.close();
    expect(eraseResponses(store, "pilot")).toEqual({
      ok: true,
      value: { erased: 0, walTruncated: true },
    });
    const wal = `${host.store}-wal`;
    expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0);
  });

  test("keeps the frozen response with the digest it was stored under", () => {
    const begun = beginCheck(store, key(), MANIFEST, authority.limits);
    if (!begun.ok) throw new Error(begun.failure.reason);
    const response = { text: "{}", digest: "d".repeat(64), redactions: 2 };
    const frozen = ok(response);
    expect(recordOutcome(store, begun.value, frozen)).toBe(frozen);
    expect(findAttempt(store, key(), "check")).toMatchObject({
      state: "settled",
      reason: null,
      response,
    });
    const launch = reserved();
    markSending(store, launch);
    here(() => settleJudge(store, launch, null));
    expect(recordOutcome(store, launch, frozen)).toBe(frozen);
    // The first result stands in either arm, and one that is not stored is not used.
    for (const [arm, id] of [
      ["check", begun.value],
      ["judge", launch],
    ] as const) {
      expect(
        recordOutcome(store, id, ok({ ...response, text: "[]" })),
      ).toMatchObject({ failure: { code: "unaffordable" } });
      expect(findAttempt(store, key(), arm)).toMatchObject({ response });
    }
  });
});

describe("a store that fails", () => {
  const blockUpdates = () =>
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt BEGIN SELECT RAISE(ABORT, 'full'); END",
    );

  test("keeps what the attempt came to in the reason, and logs what SQLite said", () => {
    const begun = beginCheck(store, key(), MANIFEST, authority.limits);
    if (!begun.ok) throw new Error(begun.failure.reason);
    blockUpdates();
    const debug = spyOn(log, "debug").mockImplementation(() => undefined);
    try {
      const came = failed("timeout", "the check did not end");
      expect(recordOutcome(store, begun.value, came)).toMatchObject({
        failure: {
          code: "unaffordable",
          reason: expect.stringContaining("timeout: the check did not end"),
          cause: came.failure,
        },
      });
      expect(debug.mock.calls[0]?.[1]?.error).toMatchObject({
        message: "full",
      });
    } finally {
      debug.mockRestore();
    }
  });

  test("answers a failed read as a failure of its own, and throws nothing", () => {
    const launch = reserved();
    markSending(store, launch);
    store.db.run("ALTER TABLE attempt RENAME TO gone");
    const usage = { inputTokens: 1, outputTokens: 1 };
    expect(here(() => settleJudge(store, launch, usage))).toBe(false);
    expect(here(() => releaseAttempt(store, launch, "cancelled"))).toBe(false);
    expect(reconcile(store, launch, usage)).toBe(false);
    expect(chargeFor(store, key())).toEqual({ state: "unread" });
    expect(here(() => recover(store))).toEqual({ ended: 0, unclosed: null });
  });

  test("counts an attempt of its own whose end it could not record", () => {
    const launch = reserved();
    markSending(store, launch);
    expect(here(() => closeReservations(store))).toBe(1);
    expect(here(() => releaseAttempt(store, launch, "cancelled"))).toBe(true);
    expect(here(() => closeReservations(store))).toBe(0);
  });

  test("is not opened through a link into a Git working tree", () => {
    const tree = join(host.dir, "tree");
    mkdirSync(join(tree, ".git"), { recursive: true });
    const link = join(host.dir, "linked.sqlite");
    symlinkSync(join(tree, "attempts.sqlite"), link);
    const opened = openAttempts(link);
    expect(opened.ok).toBe(false);
    expect(existsSync(join(tree, "attempts.sqlite"))).toBe(false);
  });

  test("says how many reservations are still open, and closes them once it can", () => {
    const launch = reserved();
    markSending(store, launch);
    // The ledger's row alone cannot be written; its settlement can.
    here(() => {
      const db = new Database(host.ledger);
      db.run(
        "CREATE TRIGGER full BEFORE INSERT ON outbound_cost_once BEGIN SELECT RAISE(ABORT, 'full'); END",
      );
      settleJudge(store, launch, { inputTokens: 1_000, outputTokens: 300 });
      expect(recover(store)).toEqual({ ended: 0, unclosed: 1 });
      expect(closeReservations(store)).toBe(1);
      db.run("DROP TRIGGER full");
      db.close();
      expect(closeReservations(store)).toBe(0);
    });
    expect(ledgerRows()).toMatchObject([{ requests: 1, cost: 10_000 }]);
  });

  test("counts a known charge once when its marker could not be cleared after both shared writes", () => {
    const launch = reserved();
    markSending(store, launch);
    // Both shared writes land; only the attempt store's marker stays set.
    store.db.run(
      "CREATE TRIGGER kept BEFORE UPDATE OF held ON attempt WHEN NEW.held = 0 BEGIN SELECT RAISE(ABORT, 'locked'); END",
    );
    here(() =>
      settleJudge(store, launch, { inputTokens: 1_000, outputTokens: 300 }),
    );
    store.db.run("DROP TRIGGER kept");
    expect(held(launch)).toBe(1);
    // An earlier release recorded a settlement under its count key alone.
    const ledger = new Database(host.ledger);
    ledger.run("DELETE FROM outbound_cost_once WHERE key <> ?", [
      `pass:${launch}`,
    ]);
    ledger.close();
    expect(ledgerRows()).toMatchObject([
      { requests: 1, cost: 10_000, unknownCost: 0, estimated: 1 },
    ]);
    expect(here(() => recover(store))).toEqual({ ended: 0, unclosed: 0 });
    expect(held(launch)).toBe(0);
    expect(shared()).toMatchObject({ spentMicros: 10_000, unknown: 0 });
    expect(ledgerRows()).toMatchObject([
      { requests: 1, cost: 10_000, unknownCost: 0, estimated: 1 },
    ]);
  });

  test("keeps the closure marker when a reconciliation lands while a stale closure runs", () => {
    const launch = reserved();
    markSending(store, launch);
    // The ledger row cannot be written, so the unknown settlement stays open.
    const db = new Database(host.ledger);
    db.run(
      "CREATE TRIGGER full BEFORE INSERT ON outbound_cost_once BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    here(() => settleJudge(store, launch, null));
    db.run("DROP TRIGGER full");
    expect(judged()?.state).toBe("unknown");
    expect(held(launch)).toBe(1);
    // Only a correction's update of the shared budget fails, as it would when
    // that write is the one a later closure has to retry.
    db.run(
      "CREATE TRIGGER priced BEFORE UPDATE ON provider_pass WHEN NEW.source = 'priced' BEGIN SELECT RAISE(ABORT, 'locked'); END",
    );
    const state = { reconciled: null as boolean | null };
    try {
      expect(
        here(() =>
          withLedgerWriter(
            () => {
              if (state.reconciled !== null) return;
              state.reconciled = reconcile(store, launch, {
                inputTokens: 1_000,
                outputTokens: 300,
              });
            },
            () => closeReservations(store),
          ),
        ),
      ).toBe(1);
    } finally {
      db.run("DROP TRIGGER priced");
      db.close();
    }
    expect(state.reconciled).toBe(true);
    expect(judged()).toMatchObject({ state: "settled", chargedMicros: 10_000 });
    expect(held(launch)).toBe(1);
    expect(launchPass(launch, host.ledger)?.source).toBe("unknown");
    // The retried closure finishes the correction the stale one recorded.
    expect(here(() => closeReservations(store))).toBe(0);
    expect(held(launch)).toBe(0);
    expect(launchPass(launch, host.ledger)).toMatchObject({
      source: "priced",
      costMicros: 10_000,
    });
  });

  test("takes an owner that cannot be judged to live, and says so", () => {
    reserved();
    const unjudged = encodeIdentity({ ...ownIdentity(), start: "" });
    store.db.query("UPDATE attempt SET owner = ?").run(unjudged);
    const warn = spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      expect(here(() => recover(store)).ended).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(judged()?.state).toBe("reserved");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("what is refused before anything is sent", () => {
  const settle: Record<
    Exclude<AttemptState, "released">,
    (id: string) => void
  > = {
    prepared: () => undefined,
    reserved: () => undefined,
    sending: (id) => void markSending(store, id),
    settled: (id) => {
      markSending(store, id);
      here(() => settleJudge(store, id, { inputTokens: 1, outputTokens: 1 }));
    },
    unknown: (id) => {
      markSending(store, id);
      here(() => settleJudge(store, id, null));
    },
  };
  test.each(["reserved", "sending", "settled", "unknown"] as const)(
    "a second attempt while the first is %s",
    (state) => {
      settle[state](reserved());
      expect(judged()?.state).toBe(state);
      expect(code(reserve())).toBe("already-attempted");
    },
  );

  test("a second live attempt, of either arm, until the first ends", () => {
    const launch = reserved("T");
    expect(code(reserve("U"))).toBe("busy");
    expect(
      beginCheck(store, key("U"), MANIFEST, authority.limits),
    ).toMatchObject({ failure: { code: "busy" } });
    expect(shared().runningMicros).toBe(WORST);
    settle.settled(launch);
    expect(code(reserve("U"))).toBe("admitted");
  });

  test("a total over the procedure's ceiling, counting settled, open and unresolved attempts", () => {
    const limits = { procedureMicros: 2 * WORST + 24, concurrent: 2 };
    settle.settled(reserved("A", { limits }));
    settle.unknown(reserved("B", { limits }));
    reserved("C", { limits });
    expect(procedureMicros(store, key())).toBe(24 + 2 * WORST);
    expect(code(reserve("D", { limits, worst: 1 }))).toBe("unaffordable");
    expect(judged("D")).toBeNull();
    expect(
      code(
        reserve("D", {
          limits: { ...limits, procedureMicros: limits.procedureMicros + 1 },
          worst: 1,
        }),
      ),
    ).toBe("admitted");
  });

  test("a worst case over what is left of the account's day", () => {
    const cap = authority.route.cap.daily;
    settle.unknown(reserved("A", { worst: cap - WORST }));
    expect(code(reserve("B", { worst: WORST + 1 }))).toBe("unaffordable");
    expect(judged("B")).toBeNull();
    expect(shared().runningMicros).toBe(0);
    expect(code(reserve("B"))).toBe("admitted");
  });

  test("anything, when the shared budget cannot be written", () => {
    mkdirSync(host.ledger);
    expect(code(reserve())).toBe("unaffordable");
    expect(judged()).toBeNull();
  });

  test("a store inside a Git working tree", () => {
    const tree = join(host.dir, "checkout");
    mkdirSync(join(tree, ".git"), { recursive: true });
    const path = join(tree, "procedures", "attempts.sqlite");
    expect(openAttempts(path)).toMatchObject({
      failure: { code: "unrecorded" },
    });
    expect(existsSync(path)).toBe(false);
  });

  test("a store whose place cannot be told", () => {
    const loop = join(host.dir, "loop");
    symlinkSync(loop, loop);
    expect(openAttempts(join(loop, "a", "attempts.sqlite"))).toMatchObject({
      failure: { code: "unrecorded", reason: expect.stringContaining("ELOOP") },
    });
  });
});

/** A child that runs `body` on this test's store and ledger, with every function of the module in scope. */
function child(body: string, args: Record<string, unknown> = {}) {
  const script = `
    import * as spend from ${JSON.stringify(join(import.meta.dir, "spend.ts"))};
    import { withLedgerPath } from ${JSON.stringify(
      join(import.meta.dir, "../../plugin/shared/outbound/ledger.ts"),
    )};
    const input = JSON.parse(process.argv.at(-1));
    const opened = spend.openAttempts(input.store);
    if (!opened.ok) throw opened.failure.reason;
    const store = opened.value;
    const charge = { repository: input.repository, route: input.route, limits: input.limits, worstMicros: input.worst };
    await withLedgerPath(input.ledger, async () => { ${body} });
  `;
  const input = JSON.stringify({
    store: host.store,
    ledger: host.ledger,
    key: key(),
    manifest: MANIFEST,
    repository: REPOSITORY,
    route: authority.route,
    limits: authority.limits,
    worst: WORST,
    ...args,
  });
  return Bun.spawn([process.execPath, "-e", script, "--", input], {
    env: { ...process.env, JIG_HOME: host.dir },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("processes racing for one place", () => {
  /** Start `keys.length` children that all wait for one file, let them go at once, and read what each was answered. */
  async function race(cases: string[]): Promise<string[]> {
    const gate = join(host.dir, "go");
    const ready = cases.map((_, i) => join(host.dir, `ready-${i}`));
    const children = cases.map((name, i) =>
      child(
        `
        await Bun.write(input.ready, "");
        const until = performance.now() + 20_000;
        while (!(await Bun.file(input.gate).exists()) && performance.now() < until) await Bun.sleep(1);
        const got = spend.reserveJudge(store, input.key, input.manifest, charge);
        console.log(got.ok ? "admitted" : got.failure.code);
        // Alive until the others have asked: a dead owner would be another case.
        while (!(await Bun.file(input.done).exists()) && performance.now() < until) await Bun.sleep(1);
        `,
        { key: key(name), gate, ready: ready[i], done: join(host.dir, "done") },
      ),
    );
    const until = performance.now() + 20_000;
    while (
      !ready.every((path) => existsSync(path)) &&
      performance.now() < until
    )
      await Bun.sleep(2);
    writeFileSync(gate, "");
    const answers = await Promise.all(
      children.map(async ({ stdout }) => {
        const { value } = await stdout.getReader().read();
        return new TextDecoder().decode(value).trim();
      }),
    );
    writeFileSync(join(host.dir, "done"), "");
    for (const one of children) await expectSpawnExited(one, 0);
    return answers.sort();
  }

  test("the same attempt is admitted once", async () => {
    expect(await race(["T", "T", "T"])).toEqual([
      "admitted",
      "already-attempted",
      "already-attempted",
    ]);
    expect(shared().runningMicros).toBe(WORST);
  }, 60_000);

  test("two cases never run at once", async () => {
    expect(await race(["T", "U"])).toEqual(["admitted", "busy"]);
    expect(shared().runningMicros).toBe(WORST);
  }, 60_000);
});

describe("a run that ends without settling", () => {
  /** Run `body` in a child that is killed where it ends. */
  async function killedAfter(body: string): Promise<void> {
    const proc = child(`${body}; process.kill(process.pid, "SIGKILL");`);
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    expectSpawnKilled({
      exitCode: proc.signalCode === null ? proc.exitCode : null,
      stdout: null,
      stderr,
    });
  }

  const RESERVE =
    "const launch = spend.reserveJudge(store, input.key, input.manifest, charge).value";
  /** How many attempts one more recovery ends; it leaves nothing open behind it. */
  const again = () => {
    const { ended, unclosed } = here(() => recover(store));
    expect(unclosed).toBe(0);
    return ended;
  };

  test("before its reservation was recorded: both budgets get it back", async () => {
    await killedAfter(RESERVE);
    // The state a process leaves that dies between the shared reservation and its own record of it.
    store.db.run("UPDATE attempt SET state = 'prepared'");
    expect(shared().runningMicros).toBe(WORST);
    expect(again()).toBe(1);
    expect(judged()).toBeNull();
    expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: 0 });
    expect(again()).toBe(0);
  }, 30_000);

  test("with a reservation and nothing sent: both budgets get it back, and the place is free", async () => {
    await killedAfter(RESERVE);
    expect(code(reserve("U"))).toBe("busy");
    expect(again()).toBe(1);
    expect(judged()).toBeNull();
    expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: 0 });
    expect(again()).toBe(0);
    expect(code(reserve())).toBe("admitted");
  }, 30_000);

  test("while sending: the whole reservation stays unresolved and nothing is sent again", async () => {
    await killedAfter(`${RESERVE}; spend.markSending(store, launch)`);
    expect(again()).toBe(1);
    expect(judged()).toMatchObject({
      state: "unknown",
      reason: "interrupted",
      reservedMicros: WORST,
      chargedMicros: null,
    });
    expect(procedureMicros(store, key())).toBe(WORST);
    expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: WORST });
    expect(ledgerRows()).toMatchObject([{ requests: 1, unknownCost: 1 }]);
    expect(again()).toBe(0);
    expect(ledgerRows()).toMatchObject([{ requests: 1, unknownCost: 1 }]);
    expect(code(reserve())).toBe("already-attempted");
    expect(code(reserve("U"))).toBe("admitted");
  }, 30_000);

  test("during a check: that was the first attempt", async () => {
    await killedAfter(
      "spend.beginCheck(store, input.key, input.manifest, input.limits)",
    );
    expect(again()).toBe(1);
    expect(findAttempt(store, key(), "check")).toMatchObject({
      state: "unknown",
      reason: "interrupted",
      response: null,
    });
    expect(beginCheck(store, key(), MANIFEST, authority.limits)).toMatchObject({
      failure: { code: "already-attempted" },
    });
  }, 30_000);

  test("after settling its own record alone: the shared budget is closed at that charge", async () => {
    await killedAfter(`${RESERVE}; spend.markSending(store, launch)`);
    store.db.run(
      "UPDATE attempt SET state = 'settled', charged = 24, input_tokens = 1, output_tokens = 1, ended_at = started_at",
    );
    expect(shared().runningMicros).toBe(WORST);
    expect(again()).toBe(0);
    expect(shared()).toMatchObject({ runningMicros: 0, spentMicros: 24 });
    expect(judged()).toMatchObject({ state: "settled", chargedMicros: 24 });
  }, 30_000);

  test("a live owner's attempt is left alone", () => {
    const launch = reserved();
    expect(here(() => recover(store))).toEqual({ ended: 0, unclosed: 1 });
    expect(judged()).toMatchObject({ launch, state: "reserved" });
    expect(shared().runningMicros).toBe(WORST);
  });
});

describe("usage the provider reports later", () => {
  test("replaces an unresolved charge, and nothing else", () => {
    const launch = reserved();
    expect(reconcile(store, launch, { inputTokens: 1, outputTokens: 1 })).toBe(
      false,
    );
    markSending(store, launch);
    here(() => settleJudge(store, launch, null));
    expect(
      here(() =>
        reconcile(store, launch, { inputTokens: 1_000, outputTokens: -1 }),
      ),
    ).toBe(false);
    expect(
      here(() =>
        reconcile(store, launch, { inputTokens: 1_000, outputTokens: 300 }),
      ),
    ).toBe(true);
    expect(judged()).toMatchObject({ state: "settled", chargedMicros: 10_000 });
    expect(procedureMicros(store, key())).toBe(10_000);
    expect(
      here(() => reconcile(store, launch, { inputTokens: 1, outputTokens: 1 })),
    ).toBe(false);
    expect(launchPass(launch, host.ledger)).toMatchObject({
      source: "priced",
      costMicros: 10_000,
      inputTokens: 1_000,
      outputTokens: 300,
    });
    expect(shared()).toMatchObject({
      runningMicros: 0,
      spentMicros: 10_000,
      retainedMicros: 0,
      unknown: 0,
    });
    expect(ledgerRows()).toMatchObject([
      {
        system: "model-provider:anthropic",
        requests: 1,
        cost: 10_000,
        unknownCost: 0,
        estimated: 1,
      },
    ]);
  });

  test("reconciles a charge that exceeded the reservation in both shared stores", () => {
    const launch = reserved();
    markSending(store, launch);
    here(() => settleJudge(store, launch, null));
    expect(
      here(() =>
        reconcile(store, launch, { inputTokens: 10_000, outputTokens: 5_000 }),
      ),
    ).toBe(true);
    expect(procedureMicros(store, key())).toBe(140_000);
    expect(shared()).toMatchObject({
      runningMicros: 0,
      spentMicros: 140_000,
      retainedMicros: 0,
      unknown: 0,
    });
    expect(ledgerRows()).toMatchObject([
      { requests: 1, cost: 140_000, unknownCost: 0, estimated: 1 },
    ]);
  });

  test("recovers a failed shared budget or ledger correction on reconcile idempotently", () => {
    const launchA = reserved("A");
    markSending(store, launchA);
    here(() => settleJudge(store, launchA, null));
    here(() => {
      const db = new Database(host.ledger);
      db.run(
        "CREATE TRIGGER block_pass BEFORE UPDATE ON provider_pass BEGIN SELECT RAISE(ABORT, 'locked'); END",
      );
      expect(
        reconcile(store, launchA, { inputTokens: 1_000, outputTokens: 300 }),
      ).toBe(true);
      expect(closeReservations(store)).toBe(1);
      expect(launchPass(launchA, host.ledger)?.source).toBe("unknown");
      db.run("DROP TRIGGER block_pass");
      db.close();
      expect(closeReservations(store)).toBe(0);
      expect(closeReservations(store)).toBe(0);
    });
    expect(shared()).toMatchObject({
      spentMicros: 10_000,
      retainedMicros: 0,
      unknown: 0,
    });
    expect(ledgerRows()).toMatchObject([
      { requests: 1, cost: 10_000, unknownCost: 0, estimated: 1 },
    ]);

    const launchB = reserved("B");
    markSending(store, launchB);
    here(() => settleJudge(store, launchB, null));
    here(() => {
      const db = new Database(host.ledger);
      db.run(
        "CREATE TRIGGER block_once BEFORE INSERT ON outbound_cost_once BEGIN SELECT RAISE(ABORT, 'full'); END",
      );
      expect(
        reconcile(store, launchB, { inputTokens: 500, outputTokens: 100 }),
      ).toBe(true);
      expect(launchPass(launchB, host.ledger)).toMatchObject({
        source: "priced",
        costMicros: 4_000,
      });
      expect(closeReservations(store)).toBe(1);
      db.run("DROP TRIGGER block_once");
      db.close();
      expect(recover(store)).toEqual({ ended: 0, unclosed: 0 });
      expect(closeReservations(store)).toBe(0);
    });
    expect(shared()).toMatchObject({
      spentMicros: 14_000,
      retainedMicros: 0,
      unknown: 0,
    });
    expect(ledgerRows()).toMatchObject([
      { requests: 2, cost: 14_000, unknownCost: 0, estimated: 2 },
    ]);
  });

  test.each([
    { label: "a current row", historical: false },
    { label: "a historical procedure row", historical: true },
  ])(
    "keeps $label retryable under a mismatched withOperation scope",
    ({ historical }) => {
      const launch = reserved();
      markSending(store, launch);
      here(() => settleJudge(store, launch, null));
      const procedureRow = ledgerRows().find(
        (r) => r.operation === "Procedure",
      );
      if (procedureRow === undefined) throw new Error("expected Procedure row");
      recordCall({
        path: host.ledger,
        at: procedureRow.hour + 1_000,
        system: procedureRow.system,
        credential: procedureRow.credential,
        operation: "Other",
        caller: "procedure",
        unit: "micro-dollars",
        repository: REPOSITORY,
        durationMs: 100,
        requests: 1,
        cost: null,
        unknownCost: true,
        estimated: false,
        once: `pass:unrelated-${historical ? "historical-" : ""}other`,
      });
      if (historical) {
        const db = new Database(host.ledger);
        db.run("DELETE FROM outbound_cost_once_row WHERE key = ?", [
          `pass:${launch}`,
        ]);
        db.close();
      }
      const usage = { inputTokens: 1_000, outputTokens: 300 };
      expect(
        here(() =>
          withOperation("Other", () => reconcile(store, launch, usage)),
        ),
      ).toBe(true);
      // The ledger correction is refused while scoped to Other, so held stays set.
      expect(held(launch)).toBe(1);
      expect(ledgerRows()).toMatchObject([
        { operation: "Other", requests: 1, cost: 0, unknownCost: 1 },
        { operation: "Procedure", requests: 1, cost: 0, unknownCost: 1 },
      ]);
      // Retrying without the mismatched scope corrects Procedure and leaves Other untouched.
      expect(here(() => recover(store))).toEqual({ ended: 0, unclosed: 0 });
      expect(held(launch)).toBe(0);
      expect(ledgerRows()).toMatchObject([
        { operation: "Other", requests: 1, cost: 0, unknownCost: 1 },
        {
          operation: "Procedure",
          requests: 1,
          cost: 10_000,
          unknownCost: 0,
          estimated: 1,
        },
      ]);
    },
  );

  test("reconciles an interrupted attempt after recovery", async () => {
    const proc = child(
      `const launch = spend.reserveJudge(store, input.key, input.manifest, charge).value; spend.markSending(store, launch); process.kill(process.pid, "SIGKILL");`,
    );
    await proc.exited;
    expect(here(() => recover(store))).toEqual({ ended: 1, unclosed: 0 });
    const launch = judged()?.launch;
    if (launch === undefined) throw new Error("expected interrupted attempt");
    expect(
      here(() =>
        reconcile(store, launch, { inputTokens: 1_000, outputTokens: 300 }),
      ),
    ).toBe(true);
    expect(here(() => closeReservations(store))).toBe(0);
    expect(launchPass(launch, host.ledger)).toMatchObject({
      source: "priced",
      costMicros: 10_000,
    });
    expect(shared()).toMatchObject({
      spentMicros: 10_000,
      retainedMicros: 0,
      unknown: 0,
    });
    expect(ledgerRows()).toMatchObject([
      { requests: 1, cost: 10_000, unknownCost: 0, estimated: 1 },
    ]);
  }, 30_000);
});
