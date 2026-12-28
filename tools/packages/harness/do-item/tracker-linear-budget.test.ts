import { git } from "../git-fixture.ts";
import { scriptArgs } from "../skill-script.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  budgetGovernor,
  credentialKey,
  budgetPath,
  memoryBudgetStore,
  sqliteBudgetStore,
  TrackerRateLimited,
} from "../../../../plugin/shared/outbound/budget.ts";
import {
  cliTransport,
  httpTransport,
  linearAnswer,
} from "../../../../packages/harness/src/shared/tracker/linear-transport.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "linear-budget-process.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const headers = (remaining: number, reset: number) => ({
  "x-ratelimit-requests-limit": "2500",
  "x-ratelimit-requests-remaining": String(remaining),
  "x-ratelimit-requests-reset": String(reset),
  "x-ratelimit-complexity-limit": "3000000",
  "x-ratelimit-complexity-remaining": "2900000",
  "x-ratelimit-complexity-reset": String(reset),
});

function counting(answer: () => Response) {
  const calls = { n: 0 };
  const fetchImpl = (async () => {
    calls.n += 1;
    return answer();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const refusal = (reset: number) =>
  new Response(
    JSON.stringify({
      errors: [
        { message: "Rate limited", extensions: { code: "RATELIMITED" } },
      ],
    }),
    { status: 400, headers: headers(0, reset) },
  );

describe("the Linear transport's request budget", () => {
  it("reads both windows from an answer, and a RATELIMITED refusal until the spent window's reset", () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const reset = now + 20 * 60_000;
    const read = linearAnswer(new Headers(headers(1200, reset)), 200, {}, now);
    expect(read).toEqual({
      requests: {
        limit: 2500,
        remaining: 1200,
        resetAt: reset,
        refillMs: 3_600_000,
      },
      complexity: {
        limit: 3_000_000,
        remaining: 2_900_000,
        resetAt: reset,
        refillMs: 3_600_000,
      },
    });
    const refused = linearAnswer(
      new Headers(headers(0, reset)),
      400,
      { errors: [{ extensions: { code: "RATELIMITED" } }] },
      now,
    );
    expect(refused.limitedUntil).toBe(reset);
  });

  it("sends nothing after a refusal until the reset it named, then sends again", async () => {
    let now = Date.now();
    const reset = now + 30 * 60_000;
    const governor = budgetGovernor(memoryBudgetStore(), {
      clock: () => now,
      share: () => null,
    });
    let refuse = true;
    const { calls, fetchImpl } = counting(() =>
      refuse
        ? refusal(reset)
        : new Response(JSON.stringify({ data: { ok: true } }), {
            status: 200,
            headers: headers(2499, reset + 3_600_000),
          }),
    );
    const transport = httpTransport("lin_api_a", fetchImpl, governor);
    await expect(transport("query { a }", {})).rejects.toBeInstanceOf(
      TrackerRateLimited,
    );
    expect(calls.n).toBe(1);
    refuse = false;
    for (let i = 0; i < 5; i++) {
      const error = await transport("query { a }", {}).catch((e) => e);
      expect(error).toBeInstanceOf(TrackerRateLimited);
      expect((error as TrackerRateLimited).resetAt).toBe(reset);
    }
    expect(calls.n).toBe(1);
    now = reset + 1;
    expect(await transport("query { a }", {})).toEqual({ ok: true });
    expect(calls.n).toBe(2);
  });

  it("keeps the dispatcher to its share of the window and lets a pass use the rest", async () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const store = memoryBudgetStore();
    const key = credentialKey("linear", "lin_api_b");
    const pass = budgetGovernor(store, { clock: () => now, share: () => null });
    pass.observe(key, {
      requests: { limit: 2500, remaining: 1200, resetAt: now + 60_000 },
    });
    const dispatcher = budgetGovernor(store, {
      clock: () => now,
      share: () => 0.5,
    });
    expect(() => dispatcher.admit("linear", key)).toThrow(/share \(50%\)/);
    expect(() => pass.admit("linear", key)).not.toThrow();
  });

  it("lets the dispatcher send again once a continuously refilling window refills past its share", () => {
    let now = Date.parse("2026-11-10T12:00:00Z");
    const store = memoryBudgetStore();
    const key = credentialKey("linear", "lin_api_c");
    const dispatcher = budgetGovernor(store, {
      clock: () => now,
      share: () => 0.5,
    });
    // The answer left 1,240 of 2,500; the reset it names is an hour of refill away.
    dispatcher.observe(key, {
      requests: {
        limit: 2500,
        remaining: 1240,
        resetAt: now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    const refused = (() => {
      try {
        dispatcher.admit("linear", key);
        return null;
      } catch (error) {
        return error as TrackerRateLimited;
      }
    })();
    expect(refused).toBeInstanceOf(TrackerRateLimited);
    // 11 requests refill in about 16 seconds, not an hour.
    expect((refused as TrackerRateLimited).resetAt - now).toBeLessThan(20_000);
    now += 20_000;
    expect(() => dispatcher.admit("linear", key)).not.toThrow();
  });

  /** The governor and store of a dispatcher at a settable clock. */
  function dispatcherAt(start: number, secret: string) {
    const clock = { now: start };
    const store = memoryBudgetStore();
    const key = credentialKey("linear", secret);
    const governor = budgetGovernor(store, {
      clock: () => clock.now,
      share: () => 0.5,
    });
    const tries = () => {
      try {
        governor.admit("linear", key);
        return null;
      } catch (error) {
        return error as TrackerRateLimited;
      }
    };
    return { clock, governor, key, tries };
  }

  it("never lets refill that came while the window was full count as spendable", () => {
    const d = dispatcherAt(1_000_000, "lin_api_e");
    // Full at 10 of 10, an hour to refill (rate 10/hour); half an hour later,
    // a full window is still 10, not 15.
    d.governor.observe(d.key, {
      requests: {
        limit: 10,
        remaining: 10,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    d.clock.now += 1_800_000;
    let admitted = 0;
    while (d.tries() === null && admitted < 20) admitted += 1;
    // Down to the floor of 5, no further.
    expect(admitted).toBe(5);
  });

  it("keeps refilling a window an unrelated answer says nothing of", () => {
    const d = dispatcherAt(2_000_000, "lin_api_f");
    d.governor.observe(d.key, {
      requests: {
        limit: 2500,
        remaining: 1240,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    d.clock.now += 20_000;
    // An answer with no request window (an error without headers) must not
    // restart the window's refill from its old count.
    d.governor.observe(d.key, {});
    expect(d.tries()).toBeNull();
  });

  it("waits for the share floor, not for one request, when the window is empty", () => {
    const d = dispatcherAt(3_000_000, "lin_api_g");
    d.governor.observe(d.key, {
      requests: {
        limit: 2500,
        remaining: 0,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    const refused = d.tries();
    expect(refused).toBeInstanceOf(TrackerRateLimited);
    // 1,251 requests refill in about 30 minutes, not in seconds, and not in
    // the hour a full reset takes.
    const wait = (refused as TrackerRateLimited).resetAt - d.clock.now;
    expect(wait).toBeGreaterThan(25 * 60_000);
    expect(wait).toBeLessThan(35 * 60_000);
    d.clock.now = (refused as TrackerRateLimited).resetAt;
    expect(d.tries()).toBeNull();
  });

  it("does not admit on a fraction of a request", () => {
    const d = dispatcherAt(4_000_000, "lin_api_h");
    const whole = budgetGovernor(memoryBudgetStore(), {
      clock: () => d.clock.now,
      share: () => null,
    });
    const key = credentialKey("linear", "lin_api_h2");
    whole.observe(key, {
      requests: {
        limit: 2500,
        remaining: 0,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    d.clock.now += 100;
    expect(() => whole.admit("linear", key)).toThrow(/no requests left/);
    d.clock.now += 1_400;
    expect(() => whole.admit("linear", key)).not.toThrow();
  });

  it("reports the recovery of the window that recovers last", () => {
    const d = dispatcherAt(5_000_000, "lin_api_i");
    d.governor.observe(d.key, {
      requests: {
        limit: 2500,
        remaining: 1240,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
      complexity: {
        limit: 3_000_000,
        remaining: 0,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    const refused = d.tries();
    expect(refused).toBeInstanceOf(TrackerRateLimited);
    // The requests recover in about 17 seconds; the complexity takes 30 minutes.
    expect(
      (refused as TrackerRateLimited).resetAt - d.clock.now,
    ).toBeGreaterThan(25 * 60_000);
    expect((refused as TrackerRateLimited).message).toMatch(/complexity/);
  });

  it("keeps reservations when a delayed answer arrives after later ones", () => {
    const d = dispatcherAt(6_000_000, "lin_api_j");
    const window = (remaining: number) => ({
      requests: {
        limit: 2500,
        remaining,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    d.governor.observe(d.key, window(1252));
    const first = d.governor.admit("linear", d.key);
    const second = d.governor.admit("linear", d.key);
    // The answers to those two arrive out of order: 1,250 first, then the
    // 1,251 the server measured between them.
    d.governor.observe(d.key, window(1250), second);
    d.governor.observe(d.key, window(1251), first);
    expect(d.tries()).toBeInstanceOf(TrackerRateLimited);
  });

  it("keeps reservations made while a slow request was in flight", () => {
    const d = dispatcherAt(7_000_000, "lin_api_k");
    const window = (remaining: number) => ({
      requests: {
        limit: 2500,
        remaining,
        resetAt: d.clock.now + 3_600_000,
        refillMs: 3_600_000,
      },
    });
    d.governor.observe(d.key, window(1260));
    const sent = d.governor.admit("linear", d.key);
    // Nine more requests leave while the first is in flight.
    for (let i = 0; i < 9; i += 1) d.governor.admit("linear", d.key);
    d.clock.now += 3_000;
    // Its answer, measured before the others, says 1,259: it must not
    // restore the capacity the others consumed (about 1,250 plus the refill).
    d.governor.observe(d.key, window(1259), sent);
    let admitted = 0;
    while (d.tries() === null && admitted < 20) admitted += 1;
    expect(admitted).toBeLessThanOrEqual(3);
  });

  it("keeps a window that resets whole walled until its reset", () => {
    let now = Date.parse("2026-11-10T12:00:00Z");
    const store = memoryBudgetStore();
    const key = credentialKey("linear", "lin_api_d");
    const dispatcher = budgetGovernor(store, {
      clock: () => now,
      share: () => 0.5,
    });
    dispatcher.observe(key, {
      requests: { limit: 2500, remaining: 1240, resetAt: now + 3_600_000 },
    });
    now += 20_000;
    expect(() => dispatcher.admit("linear", key)).toThrow(/share \(50%\)/);
  });

  it("records a refusal the command-line client reports, for the fallback period", async () => {
    const store = memoryBudgetStore();
    const governor = budgetGovernor(store, { share: () => null });
    const bin = join(mkdtempSync(join(tmpdir(), "linear-cli-")), "linear");
    dirs.push(join(bin, ".."));
    await Bun.write(
      bin,
      `#!/bin/sh\necho '{"errors":[{"message":"limited","extensions":{"code":"RATELIMITED"}}]}'\nexit 1\n`,
    );
    const { chmodSync } = await import("node:fs");
    chmodSync(bin, 0o755);
    const transport = cliTransport(bin, governor);
    await expect(transport("query { a }", {})).rejects.toBeInstanceOf(
      TrackerRateLimited,
    );
    const record = store.read(credentialKey("linear", `cli:${bin}`));
    expect(record?.limitedUntil).toBeGreaterThan(Date.now());
  });

  it("ends a claim the limit refuses with exit 5 and the reset, sending nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "linear-claim-home-"));
    dirs.push(home);
    const token = "lin_api_claim";
    const reset = Date.now() + 20 * 60_000;
    budgetGovernor(sqliteBudgetStore(budgetPath(home)), {
      share: () => null,
    }).observe(credentialKey("linear", token), {
      limitedUntil: reset,
      why: "Linear refused the request (HTTP 400, RATELIMITED)",
    });
    const configuration = join(home, ".config");
    const overlay = join(configuration, "jig.yaml");
    mkdirSync(configuration);
    await Bun.write(
      overlay,
      "issue_tracker:\n  adapter: linear\n  team: ENG\n",
    );
    git(home, ["init", "-q", "-b", "main"]);
    git(home, ["add", ".config/jig.yaml"]);
    git(home, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "Linear tracker policy",
    ]);
    git(home, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(home, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);

    const request = join(home, "request");
    const preload = join(home, "no-fetch.ts");
    await Bun.write(
      preload,
      `
      import { writeFileSync } from "node:fs";
      globalThis.fetch = () => {
        writeFileSync(${JSON.stringify(request)}, "");
        throw new Error("unexpected network request");
      };
    `,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        preload,
        ...scriptArgs("do-item/tracker"),
        "claim",
        "ENG-4",
      ],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          JIG_LAUNCH: "",
          JIG_OVERLAY: overlay,
          JIG_USER_LAYER: "off",
          LINEAR_API_KEY: token,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(child, 5);
    expect(existsSync(request)).toBe(false);
    expect(child.stderr.toString()).toContain(
      `RATE-LIMITED until ${new Date(reset).toISOString()}`,
    );
  });

  it("refuses across processes: a second process sends nothing before the reset the first was told", () => {
    const dir = mkdtempSync(join(tmpdir(), "linear-budget-"));
    dirs.push(dir);
    const store = join(dir, "budget.sqlite");
    const reset = Date.now() + 10 * 60_000;
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(["bun", FIXTURE, store, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(r, 0);
      return JSON.parse(r.stdout.toString()) as {
        fetches: number;
        ended: string;
      };
    };
    expect(run("refuse", String(reset))).toEqual({
      fetches: 1,
      ended: `limited ${reset}`,
    });
    expect(run("answer", String(reset))).toEqual({
      fetches: 0,
      ended: `limited ${reset}`,
    });
    expect(run("answer", String(reset), String(reset + 1))).toEqual({
      fetches: 1,
      ended: "answered",
    });
  });

  it("reserves each admitted request, so concurrent callers spend the balance once", () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const store = memoryBudgetStore();
    const key = credentialKey("linear", "lin_api_r");
    const governor = budgetGovernor(store, {
      clock: () => now,
      share: () => 0.5,
    });
    governor.observe(key, {
      requests: { limit: 2500, remaining: 1251, resetAt: now + 60_000 },
    });
    expect(() => governor.admit("linear", key)).not.toThrow();
    expect(() => governor.admit("linear", key)).toThrow(/share \(50%\)/);
  });

  it("keeps the newer window when a delayed answer from the older one arrives", () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const store = memoryBudgetStore();
    const key = credentialKey("linear", "lin_api_o");
    const governor = budgetGovernor(store, {
      clock: () => now,
      share: () => null,
    });
    governor.observe(key, {
      requests: { limit: 2500, remaining: 2400, resetAt: now + 3_600_000 },
    });
    governor.observe(key, {
      requests: { limit: 2500, remaining: 10, resetAt: now + 1_000 },
    });
    expect(store.read(key)?.requests.resetAt).toBe(now + 3_600_000);
  });

  it("reads a damaged stored record as none", () => {
    const home = mkdtempSync(join(tmpdir(), "linear-damaged-"));
    dirs.push(home);
    const path = budgetPath(home);
    const store = sqliteBudgetStore(path);
    const key = credentialKey("linear", "lin_api_d");
    store.update(key, () => ({
      requests: { limit: null, remaining: null, resetAt: null },
      complexity: { limit: null, remaining: null, resetAt: null },
      limitedUntil: null,
      why: null,
      observedAt: 1,
    }));
    expect(store.read(key)).not.toBeNull();
    const { Database } = require("bun:sqlite");
    const db = new Database(path);
    db.query("UPDATE tracker_budget SET value = '{}' WHERE key = ?").run(key);
    db.close();
    expect(store.read(key)).toBeNull();
    expect(() =>
      budgetGovernor(store, { share: () => 0.5 }).admit("linear", key),
    ).not.toThrow();
  });
});
