import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { encodeIdentity, ownIdentity } from "../../plugin/shared/liveness.ts";
import { withLedgerPath } from "../../plugin/shared/outbound/ledger.ts";
import {
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { canonicalJson, sha256 } from "./canonical.ts";
import type {
  CaseSnapshot,
  CheckLaunch,
  CheckOutput,
  CheckRunner,
  Coverage,
  RunnerCode,
} from "./contract.ts";
import {
  AuthorityChanged,
  type PreparedRun,
  prepareRun,
  type RunInput,
  type RunReport,
  runPrepared,
  withAuthority,
} from "./run.ts";
import {
  type Attempts,
  beginCheck,
  findAttempt,
  openAttempts,
} from "./spend.ts";
import {
  INSTANCE,
  MODEL,
  REPOSITORY,
  type TestHost,
  testHost,
} from "./test-host.ts";
import {
  answer,
  caseSnapshot,
  checkText,
  INSTRUCTIONS,
  judgeText,
  MARKER,
  POLICY,
  type Provider,
  provider,
  staged,
  STUDY,
} from "./test-judge.ts";

const RUNNER = "a".repeat(64);

type Checked = Outcome<CheckOutput, RunnerCode>;

/** A runner that starts nothing: it keeps each launch and ends it as `respond` says. */
interface FakeRunner extends CheckRunner {
  launches: CheckLaunch[];
  respond: (name: string, launch: CheckLaunch) => Checked | Promise<Checked>;
}

const printed = (stdout: string, stderr = ""): Checked =>
  ok({ stdout, stderr, durationMs: 1 });

/** What happened, in order: a check of a case, or a request about it. */
let events: string[];

function fakeRunner(identity = RUNNER): FakeRunner {
  const self: FakeRunner = {
    identity,
    launches: [],
    respond: (name) => printed(checkText(name)),
    async run(launch) {
      const name: string = JSON.parse(launch.request).case;
      self.launches.push(launch);
      events.push(`check ${name}`);
      return self.respond(name, launch);
    },
  };
  return self;
}

let host: TestHost;
let server: Provider;
let store: Attempts;
let runner: FakeRunner;

beforeEach(() => {
  events = [];
  server = provider();
  host = testHost(server.url);
  const opened = openAttempts(host.store);
  if (!opened.ok) throw new Error(opened.failure.reason);
  store = opened.value;
  runner = fakeRunner();
});
afterEach(async () => {
  host.cleanup();
  await server.stop();
});

function input(over: Partial<RunInput> = {}): RunInput {
  return {
    study: STUDY,
    instance: {
      id: INSTANCE,
      repository: REPOSITORY,
      access: ["snapshot.read", "judge.send"],
      program: [
        staged("check.ts", "console.log(1)"),
        staged("lib/areas.ts", "export {}"),
      ],
      instructions: INSTRUCTIONS,
      parameters: { paths: ["**"] },
      limits: {},
    },
    cases: [caseSnapshot("T"), caseSnapshot("U")],
    grants: host.sources,
    runner: RUNNER,
    policy: POLICY,
    runMs: 60_000,
    ...over,
  };
}

function prepared(over: Partial<RunInput> = {}): PreparedRun {
  const made = prepareRun(input(over));
  if (!made.ok) throw new Error(made.failure.reason);
  return made.value;
}

const run = (
  one: PreparedRun = prepared(),
  signal?: AbortSignal,
): Promise<RunReport> =>
  withLedgerPath(host.ledger, () =>
    runPrepared(one, {
      attempts: store,
      runner,
      ...(signal !== undefined && { signal }),
    }),
  );

const codeOf = (outcome: Outcome<unknown>): string =>
  outcome.ok ? "complete" : outcome.failure.code;

/** Each case with what its check, its judge and its charge came to. */
const outline = ({ cases }: RunReport): string[] =>
  cases.map(
    ({ case: name, check, judge, charge }) =>
      `${name}: ${codeOf(check)}, ${codeOf(judge)}, ${charge.state}`,
  );

/** The case `T` whose first evidence record has this coverage. */
function lacking(
  coverage: Coverage,
  status: "complete" | "incomplete" = "incomplete",
): CaseSnapshot {
  const evidence = caseSnapshot().manifest.evidence.map((record, at) =>
    at === 0 ? { ...record, coverage, gap: "truncated" } : record,
  );
  return caseSnapshot("T", undefined, {
    evidence,
    status,
    missing: status === "complete" ? [] : ["changed_paths"],
  });
}

const revoke = () =>
  host.grant((doc) => {
    doc.repositories = {};
  });

const setPrice = (price: string) =>
  host.machine((doc) => {
    Object.assign(doc.accounts[0] ?? {}, {
      models: [{ id: MODEL, price: { input: price, output: "20.00" } }],
    });
  });

const never = () => new Promise<Response>(() => undefined);

/** A check that runs until it is told to stop. */
const untilStopped = (_: string, launch: CheckLaunch): Promise<Checked> =>
  new Promise((resolve) => {
    const stop = () => resolve(failed("cancelled", "the check was stopped"));
    launch.signal?.addEventListener("abort", stop, { once: true });
  });

describe("preparing a run", () => {
  test("starts nothing, sends nothing and says what the run can cost at most", () => {
    const made = prepared({
      cases: [caseSnapshot("S"), lacking("unavailable"), caseSnapshot("U")],
    });
    expect(made.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(made.cases.map(({ worstMicros }) => worstMicros)).toEqual([
      144_000, 0, 144_000,
    ]);
    expect(made.maximumMicros).toBe(288_000);
    expect(server.requests).toEqual([]);
    expect(runner.launches).toEqual([]);
    expect(findAttempt(store, caseSnapshot("S").manifest, "check")).toBeNull();
    expect(Object.isFrozen(made) && Object.isFrozen(made.cases)).toBe(true);
  });

  test("never promises more than the procedure's ceiling, or the account's cap for a launch", () => {
    const limits = { procedureMicros: 200_000 };
    const { instance } = input();
    expect(prepared({ instance: { ...instance, limits } }).maximumMicros).toBe(
      200_000,
    );
    host.machine((doc) => {
      Object.assign(doc.accounts[0] ?? {}, {
        spend_cap: { daily: "5.00", per_run: "0.10", timezone: "UTC" },
      });
    });
    expect(prepared().cases[0]).toMatchObject({
      worstMicros: 100_000,
      incomplete: null,
    });
  });

  test("gives equal inputs one digest, and another one to whatever decides the run", () => {
    const { instance } = input();
    const changes: Partial<RunInput>[] = [
      {},
      {
        instance: { ...instance, program: [staged("check.ts", "other")] },
      },
      {
        instance: { ...instance, instructions: staged("judge.md", "Other.") },
      },
      { instance: { ...instance, parameters: { paths: ["docs/**"] } } },
      { instance: { ...instance, limits: { judgeMs: 1_000 } } },
      { cases: [caseSnapshot("U"), caseSnapshot("T")] },
      { cases: [caseSnapshot("T")] },
      { runner: "b".repeat(64) },
      { runMs: 1_000 },
    ];
    const digests = changes.map((over) => prepared(over).digest);
    expect(prepared().digest).toBe(digests[0] ?? "");
    setPrice("5.00");
    digests.push(prepared().digest);
    expect(new Set(digests).size).toBe(changes.length + 1);
  });

  const lacks: [string, () => CaseSnapshot, string][] = [
    ["evidence nobody has", () => lacking("unavailable"), "missing-evidence"],
    ["evidence that was cut", () => lacking("partial"), "partial-evidence"],
    [
      "cut evidence its manifest calls whole",
      () => lacking("partial", "complete"),
      "partial-evidence",
    ],
    [
      "more evidence than a request may hold",
      () => caseSnapshot("T", { changed_paths: "a ".repeat(8_000) }),
      "too-large",
    ],
    [
      "evidence that holds the marker",
      () => caseSnapshot("T", { changed_paths: { at: MARKER } }),
      "unsafe-evidence",
    ],
  ];
  test.each(lacks)("says that a case has %s", (_, snapshot, reason) => {
    const made = prepared({ cases: [snapshot(), caseSnapshot("U")] });
    expect(made.cases).toMatchObject([
      { incomplete: { code: reason }, worstMicros: 0 },
      { incomplete: null, worstMicros: 144_000 },
    ]);
    expect(JSON.stringify(made.cases[0]?.incomplete)).not.toContain("marker");
  });

  test("keeps a case whose selection eligibility was unknown incomplete, with its reason", () => {
    const made = prepareRun(input(), [
      { code: "unknown-selection", reason: "its paths could not be read" },
      null,
    ]);
    expect(made).toMatchObject({
      ok: true,
      value: {
        cases: [
          { incomplete: { code: "unknown-selection" }, worstMicros: 0 },
          { incomplete: null, worstMicros: 144_000 },
        ],
      },
    });
    expect(prepareRun(input(), [null])).toMatchObject({
      failure: { code: "invalid" },
    });
  });

  test("is denied without a grant, and to a procedure that does not ask to send", () => {
    const { instance } = input();
    expect(
      prepareRun(
        input({ instance: { ...instance, access: ["snapshot.read"] } }),
      ),
    ).toMatchObject({ failure: { code: "denied" } });
    revoke();
    expect(prepareRun(input())).toMatchObject({ failure: { code: "denied" } });
  });

  const program = staged("check.ts", "console.log(1)");
  const altered = { ...program, bytes: new TextEncoder().encode("other") };
  const refused: [string, () => Partial<RunInput>][] = [
    ["no case", () => ({ cases: [] })],
    [
      "one case twice",
      () => ({ cases: [caseSnapshot("T"), caseSnapshot("T")] }),
    ],
    ["no time", () => ({ runMs: 0 })],
    ["part of a millisecond", () => ({ runMs: 1.5 })],
    ["more time than a timer keeps", () => ({ runMs: 2 ** 31 })],
    [
      "a program that changed",
      () => ({ instance: { ...input().instance, program: [altered] } }),
    ],
    [
      "instructions that changed",
      () => ({ instance: { ...input().instance, instructions: altered } }),
    ],
    [
      "a manifest that changed",
      () => ({ cases: [{ ...caseSnapshot(), digest: sha256("other") }] }),
    ],
    ["a case of another study", () => ({ study: "other" })],
    [
      "a case of another instance",
      () => ({ cases: [caseSnapshot("T", undefined, { instance: "other" })] }),
    ],
    [
      "a case of another repository",
      () => ({
        cases: [caseSnapshot("T", undefined, { repository: "example/other" })],
      }),
    ],
    [
      "evidence cleared under another policy",
      () => ({ policy: { version: 1, exact: ["another value"] } }),
    ],
  ];
  test.each(refused)("refuses %s", (_, over) => {
    expect(prepareRun(input(over()))).toMatchObject({
      failure: { code: "invalid" },
    });
  });
});

describe("a run", () => {
  test("takes its cases in order, one at a time, the check before the judge", async () => {
    server.respond = async (name) => {
      events.push(`judge ${name}`);
      await Bun.sleep(5);
      events.push(`judged ${name}`);
      return answer(judgeText(name));
    };
    const made = prepared({ cases: [caseSnapshot("U"), caseSnapshot("T")] });
    const report = await run(made);
    expect(events).toEqual([
      "check U",
      "judge U",
      "judged U",
      "check T",
      "judge T",
      "judged T",
    ]);
    expect(report.digest).toBe(made.digest);
    expect(report.cases).toMatchObject([
      {
        case: "U",
        manifest: caseSnapshot("U").digest,
        check: { ok: true, value: { findings: [{ id: "B" }] } },
        judge: { ok: true, value: { dispositions: [{ decision: "dismiss" }] } },
        reason: null,
        charge: { state: "settled", micros: 10_000 },
      },
      { case: "T", reason: null },
    ]);
    expect(report.cases.every(({ elapsedMs }) => elapsedMs > 0)).toBe(true);
  });

  test("hands the check its program, the frozen case and a structured request", async () => {
    const snapshot = caseSnapshot();
    await run(prepared({ cases: [snapshot] }));
    const [launch] = runner.launches;
    expect(launch?.program).toEqual(input().instance.program);
    expect(launch?.timeoutMs).toBe(300_000);
    expect(JSON.parse(launch?.request ?? "")).toEqual({
      version: 1,
      case: "T",
      scope: "services/example",
      parameters: { paths: ["**"] },
      selection: { source: "changes", paths: [] },
      manifest: "/case/manifest.json",
      evidence: {
        changed_paths: "/case/evidence/changed_paths.json",
        test_ownership: "/case/evidence/test_ownership.json",
      },
    });
    const files = launch?.inputs ?? [];
    expect(
      files.map(({ path, bytes }) => [path, new TextDecoder().decode(bytes)]),
    ).toEqual([
      ["manifest.json", canonicalJson(snapshot.manifest)],
      [
        "evidence/changed_paths.json",
        snapshot.contents.get("changed_paths") ?? "",
      ],
      [
        "evidence/test_ownership.json",
        snapshot.contents.get("test_ownership") ?? "",
      ],
    ]);
    for (const file of files) expect(sha256(file.bytes)).toBe(file.sha256);
  });

  test("neither checks nor sends an incomplete case", async () => {
    const report = await run(
      prepared({ cases: [lacking("unavailable"), caseSnapshot("U")] }),
    );
    expect(outline(report)).toEqual([
      "T: missing-evidence, missing-evidence, none",
      "U: complete, complete, settled",
    ]);
    expect(events).toEqual(["check U"]);
    expect(server.requests).toHaveLength(1);
  });

  test("keeps the check's report when the judge fails, and goes on", async () => {
    server.respond = (name) =>
      name === "T"
        ? new Response("{}", { status: 500 })
        : answer(judgeText(name));
    const report = await run();
    expect(outline(report)).toEqual([
      "T: complete, provider-failure, unresolved",
      "U: complete, complete, settled",
    ]);
    expect(report.cases[0]).toMatchObject({
      reason: "provider-failure",
      check: { value: { findings: [{ id: "B" }] } },
    });
  });

  const failures: [RunnerCode, string, string][] = [
    ["timeout", "timeout", "complete"],
    ["too-large", "too-large", "complete"],
    ["check-failed", "check-failed", "complete"],
    ["not-confined", "not-confined", "not-confined"],
    ["digest-mismatch", "route-drift", "route-drift"],
  ];
  test.each(failures)(
    "after a check that ends as %s judges nothing of it, and the next case is %s then %s",
    async (code, reason, next) => {
      runner.respond = (name) =>
        name === "T" ? failed(code, "as told") : printed(checkText(name));
      const report = await run();
      const settled = next === "complete" ? "settled" : "none";
      expect(outline(report)).toEqual([
        `T: ${reason}, ${reason}, none`,
        `U: ${next}, ${next}, ${settled}`,
      ]);
      expect(server.requests).toHaveLength(next === "complete" ? 1 : 0);
      expect(runner.launches).toHaveLength(next === "complete" ? 2 : 1);
    },
  );

  test("starts nothing on another runner than the verified one", async () => {
    runner = fakeRunner("b".repeat(64));
    expect(outline(await run())).toEqual([
      "T: not-confined, not-confined, none",
      "U: not-confined, not-confined, none",
    ]);
    expect(runner.launches).toEqual([]);
    expect(findAttempt(store, caseSnapshot().manifest, "check")).toBeNull();
  });

  test("uses no check report it could not store, and ends there", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.arm = 'check' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    expect(outline(await run())).toEqual([
      "T: unaffordable, unaffordable, none",
      "U: unaffordable, unaffordable, none",
    ]);
    expect(runner.launches).toHaveLength(1);
    expect(server.requests).toEqual([]);
  });

  test("holds no marker in a reason, from a runner or from what a check wrote", async () => {
    runner.respond = (name) =>
      name === "T"
        ? failed("check-failed", `it ended with ${MARKER}`)
        : printed("no report", `it saw ${MARKER}`);
    const report = await run();
    const reasons = report.cases.map(({ check }) =>
      check.ok ? "" : check.failure.reason,
    );
    expect(reasons[0]).toBe("it ended with <redacted>");
    expect(reasons[1]).toContain("it saw <redacted>");
    for (const part of ["outside-marker", "quoted"])
      expect(JSON.stringify(report)).not.toContain(part);
  });
});

describe("a run whose records fail", () => {
  test("says what a check that failed wrote, cleared like any other reason", async () => {
    const said = new JigError("check-diagnostics", `no config at ${MARKER}`);
    runner.respond = () =>
      failed("check-failed", "the check exited with status 2", said);
    const report = await run(prepared({ cases: [caseSnapshot()] }));
    expect(report.cases[0]?.check).toEqual(
      failed(
        "check-failed",
        "the check exited with status 2; the check wrote: no config at <redacted>",
      ),
    );
  });

  test("still reports every case when the store cannot be read any more", async () => {
    server.respond = (name) => {
      if (name === "U") store.db.run("ALTER TABLE attempt RENAME TO gone");
      return answer(judgeText(name));
    };
    const cases = ["T", "U", "V"].map((name) => caseSnapshot(name));
    const report = await run(prepared({ cases }));
    expect(outline(report)).toEqual([
      "T: complete, complete, settled",
      "U: complete, unaffordable, unread",
      "V: unaffordable, unaffordable, unread",
    ]);
    expect(report.unclosed).toBeNull();
  });

  test("starts nothing when the store cannot be read at all", async () => {
    store.db.run("ALTER TABLE attempt RENAME TO gone");
    expect(outline(await run())).toEqual([
      "T: unaffordable, unaffordable, unread",
      "U: unaffordable, unaffordable, unread",
    ]);
    expect(events).toEqual([]);
  });

  test("closes at its end what could not be closed on the way, and says what is still open", async () => {
    const ledger = (body: (db: Database) => void) => {
      const db = new Database(host.ledger);
      body(db);
      db.close();
    };
    const block = (db: Database) =>
      db.run(
        "CREATE TRIGGER full BEFORE INSERT ON outbound_cost_once BEGIN SELECT RAISE(ABORT, 'full'); END",
      );
    const free = (db: Database) => db.run("DROP TRIGGER full");
    server.respond = (name) => {
      ledger(name === "T" ? block : free);
      return answer(judgeText(name));
    };
    expect((await run()).unclosed).toBe(0);
    server.respond = (name) => {
      ledger(block);
      return answer(judgeText(name));
    };
    const report = await run(prepared({ cases: [caseSnapshot("V")] }));
    expect(report.unclosed).toBe(1);
    expect(outline(report)).toEqual(["V: complete, complete, settled"]);
  });
});

describe("the host's grant is read again", () => {
  /** Nothing arrived at the provider, and the run ended as `reason` says. */
  function stopped(report: RunReport, first: string, reason: string): void {
    expect(server.requests).toEqual([]);
    expect(outline(report)).toEqual([
      `T: ${first}, ${reason}, none`,
      `U: ${reason}, ${reason}, none`,
    ]);
  }

  test("before the check: one revoked since the run was prepared starts and sends nothing", async () => {
    const made = prepared();
    revoke();
    stopped(await run(made), "denied", "denied");
    expect(runner.launches).toEqual([]);
  });

  test("before the send: one revoked while the check ran sends nothing", async () => {
    runner.respond = (name) => {
      revoke();
      return printed(checkText(name));
    };
    stopped(await run(), "complete", "denied");
    expect(runner.launches).toHaveLength(1);
  });

  test("after admission: one revoked while the store was waited for starts no check", async () => {
    const made = prepared();
    const { db } = store;
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      if (sql.includes("INSERT INTO attempt")) revoke();
      return query(sql);
    }) as typeof db.query;
    const report = await run(made);
    db.query = query as typeof db.query;
    expect(runner.launches).toEqual([]);
    expect(server.requests).toEqual([]);
    expect(report.cases[0]?.reason).toBe("denied");
  });

  test("after the credential: one revoked while it was resolved sends nothing", async () => {
    const granted = host.sources.grantsFile;
    const revoked = join(host.dir, "revoked.yaml");
    revoke();
    await Bun.write(revoked, Bun.file(granted));
    host.grant();
    host.onCredential(`cp '${revoked}' '${granted}'`);
    stopped(await run(), "complete", "denied");
    expect(runner.launches).toHaveLength(1);
  });

  test("a price that changed since the run was prepared is a route that drifted", async () => {
    const made = prepared();
    setPrice("5.00");
    stopped(await run(made), "route-drift", "route-drift");
    expect(runner.launches).toEqual([]);
  });

  test("an answer from another model ends the run, and its whole reservation is held", async () => {
    server.respond = (name) => answer(judgeText(name), { model: "other" });
    expect(outline(await run())).toEqual([
      "T: complete, route-drift, unresolved",
      "U: route-drift, route-drift, none",
    ]);
    expect(server.requests).toHaveLength(1);
  });

  test("a worst case that no longer fits the procedure's ceiling ends the run", async () => {
    server.respond = () => new Response("{}", { status: 500 });
    const limits = { procedureMicros: 160_000 };
    const cases = ["T", "U", "V"].map((name) => caseSnapshot(name));
    const { instance } = input();
    const report = await run(
      prepared({ cases, instance: { ...instance, limits } }),
    );
    expect(outline(report)).toEqual([
      "T: complete, provider-failure, unresolved",
      "U: complete, unaffordable, none",
      "V: unaffordable, unaffordable, none",
    ]);
    expect(server.requests).toHaveLength(1);
  });
});

describe("a runner that launches only while the authority still holds", () => {
  const launch = (): CheckLaunch => ({
    program: [staged("check.ts", "console.log(1)")],
    inputs: [],
    request: "{}",
    timeoutMs: 1_000,
  });

  test("asks again before every launch, and launches nothing when it failed", async () => {
    let held: Outcome<unknown, "denied" | "route-drift" | "not-confined"> =
      ok(undefined);
    const checked = withAuthority(runner, () => held);
    expect(checked.identity).toBe(runner.identity);
    expect((await checked.run(launch())).ok).toBe(true);
    expect(runner.launches).toHaveLength(1);
    held = failed("denied", "the grant was withdrawn");
    let thrown: unknown;
    try {
      await checked.run(launch());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AuthorityChanged);
    expect((thrown as AuthorityChanged).failure).toMatchObject({
      code: "denied",
    });
    expect(runner.launches).toHaveLength(1);
  });
});

describe("a prepared run", () => {
  test("is not changed by what its caller does to the inputs afterwards", async () => {
    const paths = ["**"];
    const { instance } = input();
    const made = prepared({
      cases: [caseSnapshot()],
      instance: { ...instance, parameters: { paths } },
    });
    paths[0] = "lib/**";
    await run(made);
    expect(JSON.parse(runner.launches[0]?.request ?? "{}")).toMatchObject({
      parameters: { paths: ["**"] },
    });
  });
});

/**
 * A run whose deadline passes when the test calls `pass`, so what is in flight
 * then does not depend on how fast the host got there.
 */
async function runToDeadline(pass: (arrive: () => void) => void) {
  const runMs = 59_999;
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === runMs ? deadline.signal : timeout(ms),
  );
  try {
    pass(() => deadline.abort());
    return await run(prepared({ runMs }));
  } finally {
    spy.mockRestore();
  }
}

describe("a run that ends early", () => {
  test("at its deadline while the store is waited for starts no check, and leaves the case its first attempt", async () => {
    const { db } = store;
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      if (sql.includes("INSERT INTO attempt")) Bun.sleepSync(400);
      return query(sql);
    }) as typeof db.query;
    expect(outline(await run(prepared({ runMs: 300 })))).toEqual([
      "T: cancelled, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(runner.launches).toEqual([]);
    db.query = query as typeof db.query;
    expect(outline(await run())).toEqual([
      "T: complete, complete, settled",
      "U: complete, complete, settled",
    ]);
  });

  test("at its deadline starts no check either when the store will not take the attempt back", async () => {
    const { db } = store;
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      if (sql.includes("INSERT INTO attempt")) Bun.sleepSync(400);
      if (sql.includes("'released', reason")) throw new Error("disk full");
      return query(sql);
    }) as typeof db.query;
    expect(outline(await run(prepared({ runMs: 300 })))).toEqual([
      "T: cancelled, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(runner.launches).toEqual([]);
  });

  test("at its deadline stops the check in flight, and begins no other", async () => {
    const report = await runToDeadline((arrive) => {
      runner.respond = (name, launch) => {
        const stopped = untilStopped(name, launch);
        arrive();
        return stopped;
      };
    });
    expect(outline(report)).toEqual([
      "T: cancelled, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(runner.launches).toHaveLength(1);
    expect(server.requests).toEqual([]);
  });

  test("at its deadline stops the request in flight, holds its charge and begins no other case", async () => {
    const report = await runToDeadline((arrive) => {
      server.respond = () => {
        arrive();
        return never();
      };
    });
    expect(outline(report)).toEqual([
      "T: complete, cancelled, unresolved",
      "U: cancelled, cancelled, none",
    ]);
    expect(runner.launches).toHaveLength(1);
    expect(server.requests).toHaveLength(1);
  });

  test("at its caller's word does the same, and an incomplete case keeps its own reason", async () => {
    const caller = new AbortController();
    server.respond = () => {
      caller.abort();
      return never();
    };
    const cut = caseSnapshot("V", undefined, {
      status: "incomplete",
      missing: ["workflow_scope"],
    });
    const cases = [caseSnapshot("T"), cut, caseSnapshot("W")];
    expect(outline(await run(prepared({ cases }), caller.signal))).toEqual([
      "T: complete, cancelled, unresolved",
      "V: missing-evidence, missing-evidence, none",
      "W: cancelled, cancelled, none",
    ]);
  });

  test("at its deadline while a credential is resolved waits no longer, and sends nothing", async () => {
    host.onCredential("sleep 6");
    const began = performance.now();
    expect(outline(await run(prepared({ runMs: 500 })))).toEqual([
      "T: complete, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(performance.now() - began).toBeLessThan(4_000);
    expect(server.requests).toEqual([]);
  });

  test("before it began starts nothing", async () => {
    expect(outline(await run(undefined, AbortSignal.abort()))).toEqual([
      "T: cancelled, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(events).toEqual([]);
  });
});

describe("a resumed run", () => {
  const lasting = ({ cases }: RunReport) =>
    cases.map(({ elapsedMs: _, ...rest }) => rest);

  test("reports what was stored, and checks and asks nobody twice", async () => {
    runner.respond = (name) =>
      printed(checkText(name, "dev@example.com owns no area."));
    const first = await run();
    expect(first.cases[0]?.check).toMatchObject({ value: { redactions: 1 } });
    expect(lasting(await run())).toEqual(lasting(first));
    expect(runner.launches).toHaveLength(2);
    expect(server.requests).toHaveLength(2);
  });

  test("reruns cases when literal selection paths change", async () => {
    const { instance } = input();
    await run(
      prepared({
        instance: {
          ...instance,
          selection: { source: "changes", paths: ["services/**"] },
        },
      }),
    );
    await run(
      prepared({
        instance: {
          ...instance,
          selection: { source: "changes", paths: ["docs/**"] },
        },
      }),
    );
    expect(runner.launches).toHaveLength(4);
    expect(server.requests).toHaveLength(4);
  });

  test("judges the report a stopped run had stored, without another check", async () => {
    const caller = new AbortController();
    runner.respond = (name) => {
      caller.abort();
      return printed(checkText(name));
    };
    expect(outline(await run(undefined, caller.signal))).toEqual([
      "T: complete, cancelled, none",
      "U: cancelled, cancelled, none",
    ]);
    expect(outline(await run())).toEqual([
      "T: complete, complete, settled",
      "U: complete, complete, settled",
    ]);
    expect(events).toEqual(["check T", "check U"]);
    expect(server.requests).toHaveLength(2);
  });

  test("goes past a stored failure, which counts and still costs what it did", async () => {
    server.respond = () => new Response("{}", { status: 401 });
    expect(outline(await run())).toEqual([
      "T: complete, denied, unresolved",
      "U: denied, denied, none",
    ]);
    server.respond = (name) => answer(judgeText(name));
    expect(outline(await run())).toEqual([
      "T: complete, denied, unresolved",
      "U: complete, complete, settled",
    ]);
    expect(server.requests).toHaveLength(2);
  });

  test("counts a check its process did not live to finish as the first attempt", async () => {
    const snapshot = caseSnapshot();
    const { limits } = prepared();
    beginCheck(store, snapshot.manifest, snapshot.digest, limits);
    store.db
      .query("UPDATE attempt SET owner = ?")
      .run(encodeIdentity({ ...ownIdentity(), bootId: "earlier", start: "1" }));
    expect(outline(await run())).toEqual([
      "T: already-attempted, already-attempted, none",
      "U: complete, complete, settled",
    ]);
    expect(events).toEqual(["check U"]);
  });

  test("does not judge a case again on other evidence, and reports what it cost", async () => {
    await run(prepared({ cases: [caseSnapshot()] }));
    const other = caseSnapshot("T", {
      changed_paths: ["services/example/other.ts"],
      test_ownership: 1,
    });
    expect(outline(await run(prepared({ cases: [other] })))).toEqual([
      "T: already-attempted, already-attempted, settled",
    ]);
    expect(events).toEqual(["check T"]);
    expect(server.requests).toHaveLength(1);
  });

  test("takes up no attempt that another check, prompt or setting made", async () => {
    await run(prepared({ cases: [caseSnapshot()] }));
    const { instance } = input();
    const others = [
      { ...instance, parameters: { paths: ["lib/**"] } },
      {
        ...instance,
        program: [staged("check.ts", "console.log(2)")] as const,
      },
      { ...instance, instructions: staged(INSTRUCTIONS.path, "Judge anew.") },
    ];
    for (const other of others)
      expect(
        outline(
          await run(prepared({ cases: [caseSnapshot()], instance: other })),
        ),
      ).toEqual(["T: already-attempted, already-attempted, settled"]);
    expect(events).toEqual(["check T"]);
    expect(server.requests).toHaveLength(1);
  });

  test("uses no stored report that is not the frozen one", async () => {
    const one = prepared({ cases: [caseSnapshot()] });
    await run(one, undefined);
    store.db.run(
      "UPDATE attempt SET response = replace(response, 'Narrow', 'Widen') WHERE arm = 'check'",
    );
    expect(outline(await run(one))).toEqual([
      "T: unsafe-output, unsafe-output, settled",
    ]);
  });

  test("keeps a frozen copy of checkouts and passes them to judge credential resolution", async () => {
    const missing = join(host.dir, "missing-checkout");
    const checkouts = [missing];
    const one = prepared({ cases: [caseSnapshot()], checkouts });
    checkouts.length = 0;
    expect(one.input.checkouts).toEqual([missing]);
    expect(Object.isFrozen(one.input.checkouts)).toBe(true);
    const report = await run(one);
    expect(report.cases[0]?.judge).toMatchObject({
      ok: false,
      failure: {
        code: "provider-failure",
        reason: expect.stringContaining("could not verify a checkout boundary"),
      },
    });
    expect(server.requests).toEqual([]);
  });
});
