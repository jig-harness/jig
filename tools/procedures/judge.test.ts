import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExited } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ledgerReport,
  withLedgerPath,
} from "../../plugin/shared/outbound/ledger.ts";
import { daySpend } from "../../packages/harness/src/shared/outbound/provider-budget.ts";
import { capDay } from "../../packages/harness/src/shared/outbound/provider-money.ts";
import { failed } from "../../plugin/shared/outcome.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import { canonicalJson } from "./canonical.ts";
import { type CaseSnapshot, CEILINGS } from "./contract.ts";
import {
  currentAuthority,
  preparedAuthority,
  type AuthorityRequest,
} from "./grants.ts";
import { runJudge } from "./judge.ts";
import {
  type Attempt,
  type Attempts,
  beginCheck,
  type Charge,
  chargeFor,
  findAttempt,
  openAttempts,
  procedureMicros,
} from "./spend.ts";
import {
  type GrantsDoc,
  INSTANCE,
  type MachineDoc,
  MODEL,
  REPOSITORY,
  type TestHost,
  testHost,
} from "./test-host.ts";
import {
  answer,
  caseSnapshot,
  frozenCheck,
  INSTRUCTIONS,
  judgeText,
  MARKER,
  POLICY,
  type Provider,
  provider,
  resettingProvider,
} from "./test-judge.ts";

let host: TestHost;
let server: Provider;
let store: Attempts;
let binding: string;

/** Open the store and take the binding a run would be prepared with. */
function prepare(request: AuthorityRequest = host.request): void {
  const opened = openAttempts(host.store);
  if (!opened.ok) throw new Error(opened.failure.reason);
  store = opened.value;
  const read = currentAuthority(request, host.sources);
  if (!read.ok) throw new Error(read.failure.reason);
  binding = read.value.binding;
}

beforeEach(() => {
  server = provider();
  host = testHost(server.url);
  prepare();
});
afterEach(async () => {
  host.cleanup();
  await server.stop();
});

/** What a session came to, and what the store says it cost. */
interface Judged {
  outcome: Awaited<ReturnType<typeof runJudge>>;
  charge: Charge;
}

async function judge(
  snapshot: CaseSnapshot = caseSnapshot(),
  signal: AbortSignal = new AbortController().signal,
  authority = (): ReturnType<typeof preparedAuthority> =>
    preparedAuthority(host.request, host.sources, binding),
  runMs = 60_000,
): Promise<Judged> {
  const outcome = await withLedgerPath(host.ledger, () =>
    runJudge(
      { instructions: INSTRUCTIONS, snapshot, check: frozenCheck(snapshot) },
      {
        authority,
        attempts: store,
        policy: POLICY,
        signal,
        deadline: performance.now() + runMs,
      },
    ),
  );
  return { outcome, charge: chargeFor(store, snapshot.manifest) };
}

/** The result's code, and the same from the stored attempt, where one stands. */
const code = ({ outcome }: Judged): string =>
  outcome.ok ? "complete" : outcome.failure.code;

const attempted = (snapshot = caseSnapshot()): Attempt | null =>
  findAttempt(store, snapshot.manifest, "judge");

const shared = () => {
  const read = currentAuthority(host.request, host.sources);
  const identity = read.ok ? read.value.route.identity : "";
  return daySpend(identity, capDay(currentMs(), "UTC"), host.ledger);
};

const lowerLimit = (limits: Record<string, number>) => (doc: GrantsDoc) => {
  const instances = doc.repositories[REPOSITORY]?.instances ?? {};
  Object.assign(instances[INSTANCE] ?? {}, { limits });
};

const copyOver = (from: string, to: string) => `cp '${from}' '${to}'`;

describe("a judge session", () => {
  test("finds a bare credential command outside the checkout it runs from", async () => {
    const name = "jig-judge-credential";
    const checkout = join(host.dir, "checkout");
    const planted = join(checkout, "bin");
    const trusted = join(host.dir, "trusted");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    mkdirSync(join(checkout, "work"));
    mkdirSync(planted);
    mkdirSync(trusted);
    const program = (dir: string, value: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s' '${value}'\n`);
      chmodSync(join(dir, name), 0o700);
    };
    program(planted, "planted-in-the-checkout");
    program(trusted, host.secret);
    host.machine((doc) => Object.assign(doc, { credential_command: [name] }));
    prepare();
    // The session runs from inside the checkout, with the planted program first on its PATH.
    const script = `
      const [judgeTs, grantsTs, spendTs, fixturesTs, ledgerTs, timeTs, grantsFile, machineFile, store, ledger, request, binding] = process.argv.slice(-12);
      const { runJudge } = await import(judgeTs);
      const { preparedAuthority } = await import(grantsTs);
      const { openAttempts } = await import(spendTs);
      const { caseSnapshot, frozenCheck, INSTRUCTIONS, POLICY } = await import(fixturesTs);
      const { withLedgerPath } = await import(ledgerTs);
      const { currentMs } = await import(timeTs);
      const attempts = openAttempts(store);
      if (!attempts.ok) throw new Error(attempts.failure.reason);
      const sources = { grantsFile, machineFile, now: currentMs };
      const snapshot = caseSnapshot();
      const outcome = await withLedgerPath(ledger, () =>
        runJudge(
          { instructions: INSTRUCTIONS, snapshot, check: frozenCheck(snapshot) },
          {
            authority: () => preparedAuthority(JSON.parse(request), sources, binding),
            attempts: attempts.value,
            policy: POLICY,
            signal: new AbortController().signal,
            deadline: performance.now() + 60_000,
          },
        ),
      );
      process.stdout.write(outcome.ok ? "complete" : outcome.failure.code);
    `;
    const here = import.meta.dir;
    const session = Bun.spawn(
      [
        process.execPath,
        "-e",
        script,
        "--",
        join(here, "judge.ts"),
        join(here, "grants.ts"),
        join(here, "spend.ts"),
        join(here, "test-judge.ts"),
        join(here, "../../plugin/shared/outbound/ledger.ts"),
        join(here, "../../plugin/shared/time.ts"),
        host.sources.grantsFile,
        host.sources.machineFile,
        host.store,
        host.ledger,
        JSON.stringify(host.request),
        binding,
      ],
      {
        cwd: join(checkout, "work"),
        env: {
          ...process.env,
          PATH: [planted, trusted, process.env.PATH ?? ""].join(delimiter),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await expectSpawnExited(session, 0);
    expect(await new Response(session.stdout).text()).toBe("complete");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers["x-api-key"]).toBe(host.secret);
  }, 30_000);

  test("excludes explicit checkouts when launched from HOME while keeping HOME tools reachable", async () => {
    const name = "jig-judge-explicit-checkout";
    const checkout = join(host.dir, "target-checkout");
    const planted = join(checkout, "bin");
    const home = join(host.dir, "home");
    const homeBin = join(home, "bin");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    mkdirSync(planted, { recursive: true });
    mkdirSync(homeBin, { recursive: true });
    const program = (dir: string, value: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s' '${value}'\n`);
      chmodSync(join(dir, name), 0o700);
    };
    program(planted, "planted-in-target-checkout");
    program(homeBin, host.secret);
    host.machine((doc) => Object.assign(doc, { credential_command: [name] }));
    prepare();
    const script = `
      const [judgeTs, grantsTs, spendTs, fixturesTs, ledgerTs, timeTs, grantsFile, machineFile, store, ledger, request, binding, gitDir] = process.argv.slice(-13);
      const { runJudge } = await import(judgeTs);
      const { preparedAuthority } = await import(grantsTs);
      const { openAttempts } = await import(spendTs);
      const { caseSnapshot, frozenCheck, INSTRUCTIONS, POLICY } = await import(fixturesTs);
      const { withLedgerPath } = await import(ledgerTs);
      const { currentMs } = await import(timeTs);
      const attempts = openAttempts(store);
      if (!attempts.ok) throw new Error(attempts.failure.reason);
      const sources = { grantsFile, machineFile, now: currentMs };
      const snapshot = caseSnapshot();
      const outcome = await withLedgerPath(ledger, () =>
        runJudge(
          { instructions: INSTRUCTIONS, snapshot, check: frozenCheck(snapshot) },
          {
            authority: () => preparedAuthority(JSON.parse(request), sources, binding),
            attempts: attempts.value,
            policy: POLICY,
            signal: new AbortController().signal,
            deadline: performance.now() + 60_000,
            checkouts: [gitDir],
          },
        ),
      );
      process.stdout.write(outcome.ok ? "complete" : outcome.failure.code);
    `;
    const here = import.meta.dir;
    const session = Bun.spawn(
      [
        process.execPath,
        "-e",
        script,
        "--",
        join(here, "judge.ts"),
        join(here, "grants.ts"),
        join(here, "spend.ts"),
        join(here, "test-judge.ts"),
        join(here, "../../plugin/shared/outbound/ledger.ts"),
        join(here, "../../plugin/shared/time.ts"),
        host.sources.grantsFile,
        host.sources.machineFile,
        host.store,
        host.ledger,
        JSON.stringify(host.request),
        binding,
        join(checkout, ".git"),
      ],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: [planted, homeBin, process.env.PATH ?? ""].join(delimiter),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await expectSpawnExited(session, 0);
    expect(await new Response(session.stdout).text()).toBe("complete");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers["x-api-key"]).toBe(host.secret);
  }, 30_000);

  test("refuses credential resolution when an explicit checkout boundary cannot be verified", async () => {
    const snapshot = caseSnapshot();
    const outcome = await withLedgerPath(host.ledger, () =>
      runJudge(
        { instructions: INSTRUCTIONS, snapshot, check: frozenCheck(snapshot) },
        {
          authority: () =>
            preparedAuthority(host.request, host.sources, binding),
          attempts: store,
          policy: POLICY,
          signal: new AbortController().signal,
          deadline: performance.now() + 60_000,
          checkouts: [join(host.dir, "missing-checkout")],
        },
      ),
    );
    expect(outcome).toMatchObject({
      ok: false,
      failure: {
        code: "provider-failure",
        reason: expect.stringContaining("could not verify a checkout boundary"),
      },
    });
    expect(server.requests).toEqual([]);
  });

  test("sends one request and settles it at the reported usage", async () => {
    const result = await judge();
    expect(result.outcome.ok ? "complete" : result.outcome.failure).toBe(
      "complete",
    );
    expect(result.charge).toEqual({ state: "settled", micros: 10_000 });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      path: "/v1/messages",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2026-10-21",
        "x-api-key": host.secret,
      },
    });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(attempted()).toMatchObject({
      state: "settled",
      chargedMicros: 10_000,
      reason: null,
      response: { text: canonicalJson(JSON.parse(judgeText())) },
    });
    const rows = ledgerReport({ path: host.ledger }).rows;
    expect(
      rows.map(({ unit, requests, cost }) => [unit, requests, cost]).sort(),
    ).toEqual([
      ["micro-dollars", 1, 10_000],
      ["requests", 1, 1],
    ]);
  });

  test("the request the provider sees has no tools, no marker and no credential in its body", async () => {
    await judge();
    const body = server.requests[0]?.body ?? "";
    expect(Object.keys(JSON.parse(body)).sort()).toEqual([
      "inference_geo",
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "service_tier",
      "system",
    ]);
    expect(body).not.toContain(host.secret);
    expect(body).not.toContain(MARKER);
    expect(body).not.toContain(JSON.stringify(MARKER).slice(1, -1));
  });

  test("a compatible endpoint is sent the same body with a bearer token", async () => {
    host.machine((doc: MachineDoc) => {
      doc.provider_profiles = {
        example: {
          protocol: "anthropic-messages",
          credential_env: "ANTHROPIC_AUTH_TOKEN",
          allowed_hosts: ["127.0.0.1"],
        },
      };
      Object.assign(doc.accounts[0] ?? {}, { provider: "example" });
    });
    host.grant((doc) => {
      Object.assign(doc.repositories[REPOSITORY] ?? {}, {
        allowed_providers: ["example"],
      });
    });
    prepare();
    expect(code(await judge())).toBe("complete");
    const { headers } = server.requests[0] ?? { headers: {} };
    expect(headers).toMatchObject({ authorization: `Bearer ${host.secret}` });
    expect(headers).not.toHaveProperty("x-api-key");
  });

  test("is never made twice", async () => {
    await judge();
    const again = await judge();
    expect(code(again)).toBe("already-attempted");
    expect(again.charge).toEqual({ state: "settled", micros: 10_000 });
    expect(server.requests).toHaveLength(1);
  });

  test("the credential is in no reason, row or result", async () => {
    server.respond = () => answer(`the key is ${host.secret}`);
    const result = await judge();
    expect(code(result)).toBe("unsafe-output");
    expect(JSON.stringify(result)).not.toContain(host.secret);
    for (const file of [host.store, `${host.store}-wal`, host.ledger])
      expect(readFileSync(file).includes(host.secret)).toBe(false);
  });
});

/** Nothing arrived, and nothing is held for it anywhere. */
function nothingSent(result: Judged, reason: string): void {
  expect(code(result)).toBe(reason);
  expect(result.charge).toEqual({ state: "none" });
  expect(server.requests).toEqual([]);
  expect(attempted()).toBeNull();
  expect(procedureMicros(store, caseSnapshot().manifest)).toBe(0);
  expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: 0 });
  expect(ledgerReport({ path: host.ledger }).rows).toEqual([]);
}

describe("nothing is sent", () => {
  test("once the grant is revoked", async () => {
    host.grant((doc) => {
      doc.repositories = {};
    });
    nothingSent(await judge(), "denied");
  });

  test("once the route is another one", async () => {
    host.grant((doc) => {
      Object.assign(doc.profiles.investigator ?? {}, { effort: "max" });
    });
    nothingSent(await judge(), "route-drift");
  });

  test("when the grant is revoked after the credential was resolved", async () => {
    const revoked = join(host.dir, "revoked.yaml");
    const granted = host.sources.grantsFile;
    host.grant((doc) => {
      doc.repositories = {};
    });
    await Bun.write(revoked, Bun.file(granted));
    host.grant();
    host.onCredential(copyOver(revoked, granted));
    nothingSent(await judge(), "denied");
  });

  test("when the grant is revoked while the request waits for admission", async () => {
    let reads = 0;
    const revokedAtTheDoor = () => {
      reads += 1;
      if (reads === 3)
        host.grant((doc) => {
          doc.repositories = {};
        });
      return preparedAuthority(host.request, host.sources, binding);
    };
    const result = await judge(undefined, undefined, revokedAtTheDoor);
    nothingSent(result, "denied");
  });

  test("when the price changes after the credential was resolved", async () => {
    const changed = join(host.dir, "changed.yaml");
    host.machine((doc) => {
      Object.assign(doc.accounts[0] ?? {}, {
        models: [{ id: MODEL, price: { input: "8.00", output: "20.00" } }],
      });
    });
    await Bun.write(changed, Bun.file(host.sources.machineFile));
    host.machine();
    const raise = copyOver(changed, host.sources.machineFile);
    host.onCredential(raise);
    nothingSent(await judge(), "route-drift");
    // Whatever the caller makes of the change, the reservation has to cover the request.
    host.machine();
    const current = () => currentAuthority(host.request, host.sources);
    nothingSent(await judge(undefined, undefined, current), "unaffordable");
  });

  test("without a credential, and the reason holds nothing the command printed", async () => {
    host.onCredential(`printf '%s' '${host.secret}' >&2; exit 1`);
    const result = await judge();
    nothingSent(result, "provider-failure");
    expect(JSON.stringify(result)).not.toContain(host.secret);
  });

  test("of evidence that holds the marker, or the credential itself", async () => {
    for (const held of [MARKER, host.secret]) {
      const snapshot = caseSnapshot("T", {
        changed_paths: JSON.stringify({ at: held }),
        test_ownership: 1,
      });
      nothingSent(await judge(snapshot), "unsafe-evidence");
    }
  });

  test("over the input limit", async () => {
    const snapshot = caseSnapshot("T", {
      changed_paths: "a ".repeat(8_000),
      test_ownership: 1,
    });
    nothingSent(await judge(snapshot), "too-large");
  });

  test("over the procedure's ceiling", async () => {
    host.grant(lowerLimit({ procedure_micros: 80_000 }));
    prepare();
    nothingSent(await judge(), "unaffordable");
  });

  test("while another attempt is live", async () => {
    const { manifest, digest } = caseSnapshot("U");
    expect(beginCheck(store, manifest, digest, CEILINGS).ok).toBe(true);
    nothingSent(await judge(), "unaffordable");
  });

  test("over the account's day", async () => {
    host.machine((doc) => {
      Object.assign(doc.accounts[0] ?? {}, {
        spend_cap: { daily: "0.08", timezone: "UTC" },
      });
    });
    prepare();
    nothingSent(await judge(), "unaffordable");
  });

  test("when the run was stopped first, and no credential is resolved for it", async () => {
    const resolved = join(host.dir, "resolved");
    host.onCredential(`touch '${resolved}'`);
    nothingSent(await judge(undefined, AbortSignal.abort()), "cancelled");
    expect(existsSync(resolved)).toBe(false);
  });

  test("when the run is stopped while the credential is resolved", async () => {
    const [asked, stopped] = [join(host.dir, "asked"), join(host.dir, "stop")];
    host.onCredential(
      `touch '${asked}'; until [ -e '${stopped}' ]; do sleep 0.01; done`,
    );
    const run = new AbortController();
    const judged = judge(undefined, run.signal);
    const until = performance.now() + 10_000;
    while (!existsSync(asked) && performance.now() < until) await Bun.sleep(2);
    run.abort();
    await Bun.write(stopped, "");
    nothingSent(await judged, "cancelled");
  });

  test("a stop while the credential is resolved ends the command, which is not waited for", async () => {
    const asked = join(host.dir, "asked");
    host.onCredential(`touch '${asked}'; sleep 30`);
    const run = new AbortController();
    const began = performance.now();
    const judged = judge(undefined, run.signal);
    const until = performance.now() + 10_000;
    while (!existsSync(asked) && performance.now() < until) await Bun.sleep(2);
    run.abort();
    nothingSent(await judged, "cancelled");
    expect(performance.now() - began).toBeLessThan(10_000);
  });

  test("when the send cannot be recorded first", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.state = 'sending' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    nothingSent(await judge(), "unaffordable");
  });

  test("when the session's time passed before the request", async () => {
    // Less than it takes to start the credential command.
    host.grant(lowerLimit({ judge_ms: 1 }));
    prepare();
    nothingSent(await judge(), "timeout");
  });

  test("once the run's time is up, and a credential is waited for no longer than that", async () => {
    host.onCredential("sleep 6");
    const began = performance.now();
    nothingSent(await judge(undefined, undefined, undefined, 500), "cancelled");
    expect(performance.now() - began).toBeLessThan(4_000);
  });

  /** Run `wait` in the store's write that commits the send, where no timer can fire. */
  function beforeSending(wait: () => void): void {
    const query = store.db.query.bind(store.db);
    store.db.query = ((sql: string) => {
      if (sql.includes("SET state = 'sending'")) wait();
      return query(sql);
    }) as typeof store.db.query;
  }

  test("when the run's time passes in the last look, or in the write that commits the send", async () => {
    let reads = 0;
    const slow = () => {
      reads += 1;
      if (reads === 2) Bun.sleepSync(1_600);
      return preparedAuthority(host.request, host.sources, binding);
    };
    nothingSent(await judge(undefined, undefined, slow, 1_500), "cancelled");
    beforeSending(() => Bun.sleepSync(1_600));
    nothingSent(
      await judge(undefined, undefined, undefined, 1_500),
      "cancelled",
    );
  });

  test("when the run's time passes while the shared budget is locked", async () => {
    const locked = join(host.dir, "locked");
    const release = join(host.dir, "release");
    const script = `
      const { Database } = require("bun:sqlite");
      const [ledger, locked, release] = process.argv.slice(-3);
      const db = new Database(ledger);
      db.run("PRAGMA busy_timeout = 10000");
      db.run("BEGIN IMMEDIATE");
      require("node:fs").writeFileSync(locked, "");
      const until = performance.now() + 20_000;
      while (!(await Bun.file(release).exists()) && performance.now() < until) await Bun.sleep(2);
      await Bun.sleep(2_500);
      db.run("COMMIT");
    `;
    let holder: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
    beforeSending(() => {
      holder = Bun.spawn(
        [process.execPath, "-e", script, "--", host.ledger, locked, release],
        { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
      );
      const until = performance.now() + 10_000;
      while (!existsSync(locked) && performance.now() < until) Bun.sleepSync(2);
      writeFileSync(release, "");
    });
    const result = await judge(undefined, undefined, undefined, 2_000);
    if (holder === undefined) throw new Error("the send was never recorded");
    await expectSpawnExited(holder, 0);
    nothingSent(result, "cancelled");
  }, 30_000);
});

/** The request left, so its whole reservation, or its known charge, is held everywhere. */
function held(
  result: Judged,
  reason: string,
  micros: number | null = null,
): void {
  expect(code(result)).toBe(reason);
  expect(attempted()?.reason).toBe(reason as Attempt["reason"]);
  const reserved = attempted()?.reservedMicros ?? 0;
  expect(reserved).toBeGreaterThan(80_000);
  expect(result.charge).toEqual(
    micros === null
      ? { state: "unresolved", reservedMicros: reserved }
      : { state: "settled", micros },
  );
  const counted = micros ?? reserved;
  expect(procedureMicros(store, caseSnapshot().manifest)).toBe(counted);
  const { spentMicros, retainedMicros, runningMicros } = shared();
  expect(runningMicros).toBe(0);
  expect(spentMicros + retainedMicros).toBe(counted);
  const rows = ledgerReport({ path: host.ledger }).rows;
  expect(rows.filter((row) => row.unit === "micro-dollars")).toMatchObject([
    { requests: 1, unknownCost: micros === null ? 1 : 0 },
  ]);
}

describe("a request that left is charged or held", () => {
  /** What is answered, the case's reason, and the charge where the answer reports one. */
  const failing: [string, () => Response, string, number | null][] = [
    [
      "a 500",
      () => new Response("{}", { status: 500 }),
      "provider-failure",
      null,
    ],
    [
      "a redirect",
      () => new Response(null, { status: 307, headers: { location: "/" } }),
      "provider-failure",
      null,
    ],
    [
      "a refused credential",
      () => new Response("{}", { status: 401 }),
      "denied",
      null,
    ],
    [
      "a body that is not JSON",
      () => new Response("<p>"),
      "provider-failure",
      null,
    ],
    [
      "a body of another form",
      () => Response.json([1]),
      "provider-failure",
      null,
    ],
    [
      "an answer over 256 KiB",
      () => answer("x".repeat(256 * 1024)),
      "too-large",
      null,
    ],
    [
      "another model",
      () => answer(judgeText(), { model: `${MODEL}-20260101` }),
      "route-drift",
      null,
    ],
    [
      "no usage",
      () => answer(judgeText(), { usage: undefined }),
      "provider-failure",
      null,
    ],
    [
      "usage of a cache nobody asked for",
      () =>
        answer(judgeText(), {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 9,
          },
        }),
      "provider-failure",
      null,
    ],
    [
      "usage with a negative count",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: -1, output_tokens: 1 },
        }),
      "provider-failure",
      null,
    ],
    [
      "usage with a fractional count",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 1, output_tokens: 0.5 },
        }),
      "provider-failure",
      null,
    ],
    [
      "usage at another tier's price",
      () =>
        answer(judgeText(), {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            service_tier: "priority",
          },
        }),
      "provider-failure",
      null,
    ],
    [
      "usage at another region's price",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 1, output_tokens: 1, inference_geo: "us" },
        }),
      "provider-failure",
      null,
    ],
    [
      "an answer cut at the output limit",
      () => answer(judgeText(), { stop_reason: "max_tokens" }),
      "too-large",
      10_000,
    ],
    [
      "a refusal",
      () => answer("", { stop_reason: "refusal" }),
      "provider-failure",
      10_000,
    ],
    [
      "a tool call beside a whole response",
      () =>
        answer("", {
          content: [
            { type: "text", text: judgeText() },
            { type: "tool_use", id: "a", name: "b", input: {} },
          ],
        }),
      "malformed-response",
      10_000,
    ],
    [
      "a response outside the format",
      () => answer("The check is right."),
      "malformed-response",
      10_000,
    ],
    [
      "more tokens than the request allowed",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 1_000, output_tokens: 4_001 },
        }),
      "unaffordable",
      84_020,
    ],
    [
      "more input than the request had bytes",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 16_001, output_tokens: 300 },
        }),
      "unaffordable",
      70_004,
    ],
    [
      "a 500 that reports its usage",
      () =>
        Response.json(
          {
            model: MODEL,
            usage: { input_tokens: 1_000, output_tokens: 300 },
          },
          { status: 500 },
        ),
      "provider-failure",
      10_000,
    ],
  ];
  test.each(failing)("after %s", async (_, respond, reason, micros) => {
    server.respond = respond;
    held(await judge(), reason, micros);
    expect(server.requests).toHaveLength(1);
  });

  test("at its reported usage, wherever the answer names no region of its own price", async () => {
    for (const [at, geo] of [undefined, null, "not_available"].entries()) {
      const usage = {
        input_tokens: 1_000,
        output_tokens: 300,
        inference_geo: geo,
      };
      server.respond = (name) => answer(judgeText(name), { usage });
      const result = await judge(caseSnapshot(`T${at}`));
      expect(code(result)).toBe("complete");
      expect(result.charge).toEqual({ state: "settled", micros: 10_000 });
    }
  });

  test("when the store cannot be read after the answer, and the answer is not used", async () => {
    server.respond = () => {
      store.db.run("ALTER TABLE attempt RENAME TO gone");
      return answer(judgeText());
    };
    const result = await judge();
    store.db.run("ALTER TABLE gone RENAME TO attempt");
    expect(result).toMatchObject({
      outcome: {
        failure: {
          code: "unaffordable",
          reason: expect.stringContaining("could not be stored"),
        },
      },
      charge: { state: "unread" },
    });
    expect(attempted()).toMatchObject({ state: "sending", response: null });
  });

  test("an attempt that cannot be ended is named, since it holds the place of every later one", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.state = 'released' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    let reads = 0;
    const revoked = (): ReturnType<typeof preparedAuthority> => {
      reads += 1;
      return reads === 1
        ? preparedAuthority(host.request, host.sources, binding)
        : failed("denied", "the grant is gone");
    };
    const before = await judge(undefined, undefined, revoked);
    store.db.run("DROP TRIGGER full");
    expect(before.outcome).toMatchObject({
      failure: {
        code: "unaffordable",
        reason: expect.stringMatching(
          /denied: the grant is gone.*not be ended/,
        ),
      },
    });
    expect(attempted()).toMatchObject({ state: "reserved" });
  });

  test("when its charge cannot be recorded, and the answer is not used", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.state IN ('settled', 'unknown') BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    const result = await judge();
    expect(code(result)).toBe("unaffordable");
    const reserved = attempted()?.reservedMicros ?? 0;
    expect(result.charge).toEqual({
      state: "unresolved",
      reservedMicros: reserved,
    });
    expect(attempted()).toMatchObject({ state: "sending", response: null });
    expect(shared().runningMicros).toBe(reserved);
  });

  test("after a connection reset once the body was delivered", async () => {
    const reset = resettingProvider();
    try {
      host.machine((doc) => {
        Object.assign(doc.accounts[0] ?? {}, { base_url: reset.url });
      });
      prepare();
      const result = await judge();
      expect(reset.read()).toBe(1);
      held(result, "provider-failure");
    } finally {
      reset.stop();
    }
  });

  test("after its deadline", async () => {
    host.grant(lowerLimit({ judge_ms: 2_000 }));
    prepare();
    server.respond = () => new Promise<Response>(() => undefined);
    held(await judge(), "timeout");
    expect(server.requests).toHaveLength(1);
  });

  test("after the run ends while it is in flight", async () => {
    const run = new AbortController();
    server.respond = () => {
      run.abort();
      return new Promise<Response>(() => undefined);
    };
    held(await judge(undefined, run.signal), "cancelled");
  });

  test("a provider that asked to wait is not asked again, and what was not sent may be", async () => {
    server.respond = () =>
      new Response("{}", { status: 429, headers: { "retry-after": "600" } });
    held(await judge(), "provider-failure");
    const other = caseSnapshot("U");
    const result = await judge(other);
    expect(code(result)).toBe("provider-failure");
    expect(result.charge).toEqual({ state: "none" });
    expect(attempted(other)).toBeNull();
    expect(server.requests).toHaveLength(1);
  });
});
