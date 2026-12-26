// Scope: a failed run leaves its cause and the input it was judged from on the
// host: with a real Hub, clone and dispatcher loop for a red check and for an
// agent that fails, and the bounds of what is kept, cleaned and deleted.
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cleanerFor,
  credentialsOf,
} from "../../packages/dispatcher/src/host/failure-text.ts";
import {
  type EndedRun,
  givenTo,
  inputSweep,
  keepFailure as startKeeping,
  readFailures,
  sweepFailureInputs,
} from "../../packages/dispatcher/src/host/failures.ts";
import { startHarness } from "../../packages/dispatcher/src/host/harness.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { failedTests } from "../../packages/dispatcher/src/host/round-log.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  makeLoopConfig,
  makeLoopHarness,
  writeLimitsHarness,
} from "./dispatcher-loop-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { openPullWorld, ROUND } from "./hub-hold-rounds-fixture.ts";

/** Until both files are written. */
async function keepFailure(...given: Parameters<typeof startKeeping>) {
  await using _kept = startKeeping(...given);
}

const DAY = 86_400_000;
/** What the fixture's unit gives its agent. */
const GIVEN = "test-token";
const SHAPED = `ghp_${"a1B2".repeat(9)}`;
const MAIN = join(import.meta.dir, "../../packages/dispatcher/src/main.ts");

type World = Awaited<ReturnType<typeof openPullWorld>>;

/** Every file of the host's failures, as text. */
function filesOf(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Answers the handshake, writes `said` and answers the order with `reply`.
 * With `launchedAs`, the harness names that build at the launch alone: it was
 * replaced after the host had checked it. */
function planHarness(
  { harness }: World,
  said: string,
  reply: object,
  launchedAs = harness.digest,
) {
  const program = `${harness.script}-planned.ts`;
  writeFileSync(
    program,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "limits") {
  console.log(JSON.stringify({ state: "unknown" }));
  process.exit(0);
}
const send = (kind, frame, payload) =>
  console.log(JSON.stringify({ kind, v: 1, id: "f".repeat(32), replyTo: frame.id, payload }));
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.kind === "harness.handshake")
    send(frame.kind, frame, {
      harnessDigest: process.cwd().includes("jig-probe-")
        ? ${JSON.stringify(harness.digest)}
        : ${JSON.stringify(launchedAs)},
      protocolVersion: 1,
      supportedWorkflows: ["ci.repair"],
      ready: true,
    });
  else if (frame.kind === "ci.repair") {
    writeFileSync(2, ${JSON.stringify(said)});
    const { kind, ...payload } = ${JSON.stringify(reply)};
    send(kind, frame, {
      workId: frame.payload.workId,
      attempt: frame.payload.attempt,
      ...payload,
    });
    process.exit(0);
  }
}
`,
  );
  writeFileSync(
    harness.script,
    `#!/bin/sh\nexec '${process.execPath}' --no-install '${program}' "$@"\n`,
    { mode: 0o755 },
  );
}

async function repairRedCheck(world: World, log: string) {
  await world.readPull({
    headRef: {
      target: {
        oid: world.repo.headSha,
        statusCheckRollup: {
          contexts: list([
            {
              __typename: "CheckRun",
              databaseId: 12,
              name: "gates",
              isRequired: true,
              startedAt: "2026-12-16T11:00:00Z",
              status: "COMPLETED",
              conclusion: "FAILURE",
              checkSuite: { app: { slug: "github-actions" } },
            },
          ]),
        },
      },
    },
  });
  const offered = await world.store.offerRound({
    workId: ROUND,
    ...world.hostTerm(),
  });
  expect(offered).toMatchObject({ ok: true });
  world.gh.set({ rest: { "pulls/7": { state: "open", labels: [] } } });
  // The fixture's gh prints JSON, and a job's log is plain text.
  const { gh } = world.gh;
  renameSync(gh, `${gh}-json`);
  writeFileSync(`${gh}.log`, log);
  writeFileSync(
    gh,
    `#!/bin/sh\ncase "$*" in *actions/jobs/12/logs*) exec cat '${gh}.log' ;; esac\nexec '${gh}-json' "$@"\n`,
    { mode: 0o755 },
  );
  const taken = await world.attempts.take(await world.nextOffer());
  assert(typeof taken === "object" && "ended" in taken, JSON.stringify(taken));
  await taken.ended;
  return [...readFailures(world.config, world.scratch.clock.now())];
}

const proposed = (world: World, more: object = {}) => ({
  kind: "ci.proposed",
  evidenceRevision: 1,
  expectedHeadSha: world.repo.headSha,
  artifacts: [
    {
      artifactId: "a".repeat(32),
      kind: "log-summary",
      relativePath: "result.json",
      digest: `sha256:${"c".repeat(64)}`,
      sizeBytes: 1,
    },
  ],
  localChecksPassed: true,
  usage: {
    inputTokens: 1,
    outputTokens: 1,
    tokenBreakdown: [
      {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        inputTokens: 1,
        outputTokens: 1,
        startedAtMs: 1,
        endedAtMs: 2,
      },
    ],
  },
  summary: "The clock test is a flake.",
  ...more,
});

test("a red check leaves its log, change and failed tests beside the cause", async () => {
  await using world = await openPullWorld();
  planHarness(world, "", proposed(world, { unrelatedChecks: ["gates"] }));
  const failures = await repairRedCheck(
    world,
    `sign in with ${GIVEN} and ${SHAPED}\n(fail) clock > ticks [5.00ms]\n`,
  );
  expect(world.events.map(({ event }) => event)).toContain("failure-kept");
  expect(failures).toHaveLength(1);
  const [failure] = failures;
  expect(failure).toMatchObject({
    schema: "jig-failure/v1",
    source: "ci",
    workId: ROUND,
    attempt: 1,
    kind: "ci.repair",
    cause: {
      code: "unrelated-checks",
      reason: "The clock test is a flake.",
      unrelatedChecks: ["gates"],
    },
    input: {
      change: { baseSha: world.repo.baseSha, headSha: world.repo.headSha },
      failedTests: ["clock > ticks"],
      checks: [{ name: "gates", runId: "12" }],
    },
  });
  expect(failure?.input?.change.diff?.text).toContain("+branch");
  expect(failure?.input?.checks[0]?.log.text).toContain("sign in with ***");
  const kept = filesOf(join(world.config.state, "hub-test.failures"));
  expect(kept).toHaveLength(2);
  for (const file of kept) {
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(GIVEN);
    expect(text).not.toContain(SHAPED);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});

const refusal = {
  kind: "worker.refused",
  code: "proposal-mismatch",
  reason: `The agent left no result for ${GIVEN}`,
};

test("a failed agent leaves the end of its output beside the cause", async () => {
  await using world = await openPullWorld();
  planHarness(world, `took ${GIVEN}\nError: no result\n`, refusal);
  const [failure] = await repairRedCheck(world, "failed test");
  expect(failure).toMatchObject({
    source: "agent",
    cause: {
      code: "proposal-mismatch",
      reason: "The agent left no result for ***",
    },
    input: { agentOutput: { text: "took ***\nError: no result\n" } },
  });
  expect(world.finished()).toBe(1);
});

test("a harness replaced before the launch is recorded with that cause", async () => {
  await using world = await openPullWorld();
  planHarness(world, "", refusal, `sha256:${"9".repeat(64)}`);
  const [failure] = await repairRedCheck(world, "failed test");
  expect(failure?.cause.code).toBe("version-incompatible");
  expect(failure?.cause.reason).toContain("not the expected build");
});

test("a long output keeps whole lines of its end, also past a slow journal", async () => {
  await using world = await openPullWorld();
  let passedOn = 0;
  using _errors = spyOn(process.stderr, "write").mockImplementation(((
    chunk: Uint8Array,
  ) => {
    passedOn += chunk.length;
    setTimeout(() => process.stderr.emit("drain"), 5);
    return false;
  }) as typeof process.stderr.write);
  const said = `${"a whole line\n".repeat(30_000)}the end\n`;
  planHarness(world, said, refusal);
  const [failure] = await repairRedCheck(world, "failed test");
  const { text = "", cut } = failure?.input?.agentOutput ?? {};
  expect(cut).toBe(true);
  expect(text).toEndWith("a whole line\nthe end\n");
  expect(passedOn).toBe(said.length);
});

test("a line that lost its start is left out, because it may end a secret", async () => {
  using host = scratchHost();
  const program = join(host.directory, "loud.sh");
  // One write is shorter than its line, so the cut falls within a line.
  const line = `start${"x".repeat(100_000)}`;
  writeFileSync(join(host.directory, "said"), `${line}\n`.repeat(6));
  writeFileSync(
    program,
    `#!/bin/sh\nexec cat '${join(host.directory, "said")}' >&2\n`,
    { mode: 0o700 },
  );
  const digest = `sha256:${"a".repeat(64)}`;
  using _errors = spyOn(process.stderr, "write").mockReturnValue(true);
  const session = await startHarness(
    { program, manifestDigest: digest, packageDigest: digest },
    host.directory,
  );
  await session.end();
  const { text, isCut } = await session.output();
  expect(isCut).toBe(true);
  expect(text.split("\n").filter((each) => each && each !== line)).toEqual([]);
  expect(text).toContain(line);
});

test("a standard error that breaks while it is full stops no agent", async () => {
  await using world = await openPullWorld();
  using _errors = spyOn(process.stderr, "write").mockImplementation((() => {
    setTimeout(() => {
      if (process.stderr.listenerCount("error") > 0)
        process.stderr.emit("error", new Error("write EPIPE"));
    }, 5);
    return false;
  }) as typeof process.stderr.write);
  planHarness(world, `${"a whole line\n".repeat(30_000)}the end\n`, refusal);
  const [failure] = await repairRedCheck(world, "failed test");
  expect(failure?.cause.code).toBe("proposal-mismatch");
  expect(failure?.input?.agentOutput?.text).toEndWith("the end\n");
});

test("an output that cannot be cleaned is dropped with a note, and the cause stays", async () => {
  await using world = await openPullWorld();
  const hidden = Buffer.from(GIVEN).toString("base64");
  planHarness(world, `Authorization: ${hidden}x\nplain ${hidden}\n`, refusal);
  const [failure] = await repairRedCheck(world, "failed test");
  expect(failure?.cause.code).toBe("proposal-mismatch");
  expect(failure?.input?.agentOutput).toEqual({
    dropped: "It may hold a secret, so it was not kept",
  });
  expect(failure?.input?.checks[0]?.log.text).toContain("failed test");
  for (const file of filesOf(join(world.config.state, "hub-test.failures")))
    expect(readFileSync(file, "utf8")).not.toContain(hidden);
});

/** A host's directory, and a failed pickup on it. */
function scratchHost() {
  const directory = mkdtempSync(join(tmpdir(), "jig-failures-"));
  const events: { event: string; details?: object }[] = [];
  let nowMs = 1_800_000_000_000;
  const places = { state: directory, instance: "hub" };
  const ports = {
    config: { ...places, git: "/bin/false", repositories: {} },
    clock: { now: () => nowMs, sleep: () => Promise.resolve() },
    log: (event: string, details?: object) =>
      events.push(details ? { event, details } : { event }),
  } as unknown as Parameters<typeof startKeeping>[0];
  const runner = { name: "one", kind: "claude", model: "claude-opus-5" };
  const run = (
    edit: Partial<EndedRun> = {},
    said = "",
    checks: object[] = [],
  ) =>
    ({
      offer: {
        repo: "acme/app",
        actionKind: "pickup.start",
        target: { targetKind: "pickup", itemId: "1", baseSha: "b".repeat(40) },
      },
      grant: { workId: "issue:x", attempt: 1, leaseId: "d".repeat(32) },
      answer: { kind: "ended" },
      signal: new AbortController().signal,
      given: givenTo(
        runner as Parameters<typeof givenTo>[0],
        { CLAUDE_CODE_OAUTH_TOKEN: GIVEN },
        { failedChecks: checks } as Parameters<typeof givenTo>[2],
      ),
      session: { output: async () => ({ text: said, isCut: false }) },
      ...edit,
    }) as unknown as EndedRun;
  return {
    directory,
    events,
    ports,
    places,
    run,
    pass: (ms: number) => {
      nowMs += ms;
    },
    failures: (more: object = {}) => [
      ...readFailures({ ...places, ...more }, nowMs),
    ],
    now: () => nowMs,
    [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }),
  };
}

const aborted = (reason: string) => AbortSignal.abort(reason);

describe("what is recorded", () => {
  test.each<[string, Partial<EndedRun>]>([
    ["the host stopped", { signal: aborted("host-shutdown") }],
    ["a person stopped the work", { signal: aborted("work-stopped") }],
    [
      "the run proposed a pickup",
      { answer: { kind: "proposed", proposal: {} } as EndedRun["answer"] },
    ],
  ])("nothing when %s", async (_what, edit) => {
    using host = scratchHost();
    await keepFailure(host.ports, host.run(edit, "words"));
    expect(host.failures()).toEqual([]);
    expect(host.events).toEqual([]);
  });

  test("a pickup that ran out of time, with the commit it started from", async () => {
    using host = scratchHost();
    const signal = aborted("deadline");
    await keepFailure(host.ports, host.run({ signal }, "still working\n"));
    const sha = "b".repeat(40);
    expect(host.failures()).toMatchObject([
      {
        source: "agent",
        cause: { code: "deadline" },
        input: {
          change: { baseSha: sha, headSha: sha },
          agentOutput: { text: "still working\n" },
        },
      },
    ]);
  });

  test("a store that fails changes nothing for the attempt", async () => {
    using host = scratchHost();
    writeFileSync(join(host.directory, "hub.failures"), "");
    await keepFailure(host.ports, host.run());
    expect(host.events).toMatchObject([{ event: "failure-not-kept" }]);
  });

  test("the cause alone when its input cannot be kept", async () => {
    using host = scratchHost();
    const session = { output: () => Promise.reject(new Error("gone")) };
    await keepFailure(host.ports, host.run({ session }));
    expect(host.events).toMatchObject([{ event: "failure-input-not-kept" }]);
    expect(host.failures()).toMatchObject([
      { cause: { code: "ended" }, input: null },
    ]);
  });

  test("a damaged file is named, and the other failures are read", async () => {
    using host = scratchHost();
    const directory = join(host.directory, "hub.failures");
    await keepFailure(host.ports, host.run());
    const damaged = `1700000000000-${"e".repeat(32)}.json`;
    writeFileSync(join(directory, damaged), '{"schema":');
    const unread: string[] = [];
    const read = readFailures(host.places, host.now(), (file) =>
      unread.push(file),
    );
    expect([...read]).toHaveLength(1);
    expect(unread).toEqual([join(directory, damaged)]);
  });

  test("a sign-in that the run renewed is masked, old and new", async () => {
    using host = scratchHost();
    const renewed = "renewed-sign-in";
    const given = { ...host.run().given, credentialsNow: () => [renewed] };
    await keepFailure(host.ports, host.run({ given }, `${GIVEN} ${renewed}`));
    expect(host.failures()[0]?.input?.agentOutput?.text).toBe("*** ***");
  });

  test("no text when a credential of the run cannot be read", async () => {
    using host = scratchHost();
    const given = { ...host.run().given, credentials: undefined };
    await keepFailure(host.ports, host.run({ given }, "words"));
    expect(host.failures()[0]?.input?.agentOutput?.text).toBeUndefined();
    expect(host.failures()[0]?.input?.agentOutput?.dropped).toBeString();
  });
});

test("one input stays within 64 KiB and says that it was cut", async () => {
  using host = scratchHost();
  const checks = Array.from({ length: 40 }, (_, index) => ({
    provider: "github-actions",
    checkName: `check ${index}`,
    runId: String(index),
    logExcerpt: `(fail) case ${index}\n${'"é\n'.repeat(5_000)}`,
  }));
  await keepFailure(host.ports, host.run({}, "x y\n".repeat(60_000), checks));
  const [file] = filesOf(join(host.directory, "hub.failures", "inputs"));
  expect(statSync(file ?? "").size).toBeLessThanOrEqual(64 << 10);
  const input = host.failures()[0]?.input;
  expect(input?.cut).toBe(true);
  expect(input?.agentOutput?.cut).toBe(true);
  expect(input?.checks[0]?.log.text).toStartWith("(fail) case 0");
  expect(input?.failedTests).toContain("case 31");
});

describe("how long an input is kept", () => {
  test("90 days, and then its cause stays", async () => {
    using host = scratchHost();
    const sweep = inputSweep(host.ports);
    await keepFailure(host.ports, host.run({}, "words"));
    host.pass(90 * DAY - 1);
    sweep();
    expect(host.failures()[0]?.input?.agentOutput?.text).toBe("words");
    expect(host.failures()[0]?.inputKeptUntil).toBe(
      Temporal.Instant.fromEpochMilliseconds(host.now() + 1).toString(),
    );
    host.pass(3_600_000);
    // An input past its time is not shown, even before it is deleted.
    expect(host.failures()[0]?.input).toBeNull();
    sweep();
    expect(filesOf(join(host.directory, "hub.failures", "inputs"))).toEqual([]);
    expect(host.failures()).toMatchObject([
      { cause: { code: "ended" }, input: null },
    ]);
    expect(host.events.at(-1)?.event).toBe("failure-inputs-removed");
  });

  test("a shorter setting also ends the inputs that are there", async () => {
    using host = scratchHost();
    await keepFailure(host.ports, host.run({}, "words"));
    const short = { ...host.places, failureInputDays: 1 };
    expect(sweepFailureInputs(short, host.now() + DAY - 1)).toBe(0);
    expect(sweepFailureInputs(short, host.now() + DAY)).toBe(1);
  });

  test("a running dispatcher deletes it", async () => {
    using host = scratchHost();
    await keepFailure(host.ports, host.run({}, "words"));
    const inputs = join(host.directory, "hub.failures", "inputs");
    const harness = writeLimitsHarness(host.directory, "limits", "exit 1");
    const config = makeLoopConfig(host.directory, "hub", harness, []);
    const clock = { now: host.now, sleep: async () => undefined };
    const loop = makeLoopHarness(config, clock);
    const stop = new AbortController();
    const done = runHost(loop.ports, stop.signal);
    try {
      await eventually("the first feed poll", () => loop.polls() > 0);
      expect(filesOf(inputs)).toHaveLength(1);
      host.pass(90 * DAY);
      loop.tickFeed();
      await eventually("the clean-up", () => filesOf(inputs).length === 0);
    } finally {
      stop.abort();
      await done;
    }
    expect(host.failures()).toHaveLength(1);
  });

  test("an input whose write was cut short is deleted too", async () => {
    using host = scratchHost();
    await keepFailure(host.ports, host.run({}, "words"));
    const inputs = join(host.directory, "hub.failures", "inputs");
    const [file = ""] = filesOf(inputs);
    // What a kill, or a full disk, leaves before the file has its name.
    renameSync(file, `${file}.next`);
    sweepFailureInputs(host.places, host.now() + 90 * DAY - 1);
    expect(filesOf(inputs)).toHaveLength(1);
    sweepFailureInputs(host.places, host.now() + 90 * DAY);
    expect(filesOf(inputs)).toEqual([]);
  });
});

/** A value cut into pieces too short to give it away, with `between`. */
const piecesOf = (value: string, between: string) =>
  value.match(/.{1,15}/g)?.join(between) ?? "";

describe("the cleaner", () => {
  const secret = "opaque+value/of-34-signs-in-a-row_";
  const clean = cleanerFor([secret]);
  test.each([
    ["the value", secret],
    ["a value with colors", `opaque+value\u001b[0m/of-34-signs-in-a-row_`],
    ["another token", SHAPED],
    ["a Linear app's token", `lin_oauth_${"a1B2".repeat(16)}`],
    ["a named password", "password=hunter2hunter2"],
    ["an address", "someone@example.com"],
  ])("masks %s", (_what, text) => {
    const kept = clean(`before ${text} after`);
    expect(kept).toContain("before ");
    expect(kept).not.toContain(text);
    expect(kept).not.toContain("signs-in-a-row");
  });
  test.each([
    [
      "a value broken over lines",
      `${secret.slice(0, 17)}\n${secret.slice(17)}`,
    ],
    ["the end of a value", secret.slice(8)],
    ["its hex", Buffer.from(secret).toString("hex")],
    ["its base64", Buffer.from(`user:${secret}`).toString("base64")],
    ["its URL form", encodeURIComponent(secret)],
    ["its hex in capitals", Buffer.from(secret).toString("hex").toUpperCase()],
    [
      "its hex in pairs",
      Buffer.from(secret).toString("hex").match(/../g)?.join(":"),
    ],
    ["lines of a listing", piecesOf(secret, "\n| ")],
    ["lines of a diff", piecesOf(secret, "\n+")],
    ["numbered lines", piecesOf(secret, "\n  12 | ")],
    ["pieces put together", piecesOf(secret, '" + "')],
    ["pieces with invisible signs between", piecesOf(secret, "\u200b")],
    ["a dash between each sign", [...secret].join("-")],
    [
      "a line that begins with its digits",
      "opaque+value\n| /of-\n34 | -signs-in\n| -a-row_",
    ],
    ["the end of a private key", "MIIabc\n-----END PRIVATE KEY-----"],
    ["its quoted start", "| -----BEGIN PRIVATE KEY-----\n| MIIabc"],
    ["binary data", "a\0b"],
  ])("refuses %s", (_what, text) => {
    expect(clean(`before\n${text}\nafter`)).toBeUndefined();
  });
  test("leaves plain text alone", () => {
    const text =
      "error TS2322: Type 'string' is not assignable\n  at a.ts:3:1\n";
    expect(clean(text)).toBe(text);
  });
  test("knows the values of a sign-in file, and says when there is none", () => {
    using host = scratchHost();
    const runner = {
      kind: "codex",
      signIn: host.directory,
    } as Parameters<typeof credentialsOf>[0];
    expect(credentialsOf(runner, {})).toBeUndefined();
    writeFileSync(
      join(host.directory, "auth.json"),
      JSON.stringify({
        tokens: { access_token: secret },
        last_refresh: "2026-12-25T10:11:12.123Z",
      }),
    );
    expect(credentialsOf(runner, {})).toEqual([secret]);
  });
});

describe("a short value", () => {
  const short = "k7Qm2Xw9Lp4z";
  const clean = cleanerFor([short]);
  test.each([
    ["the value", short],
    ["over two lines", `${short.slice(0, 6)}\n${short.slice(6)}`],
    [
      "over two lines of a listing",
      `${short.slice(0, 6)}\n| ${short.slice(6)}`,
    ],
  ])("refuses %s", (_what, text) => {
    const kept = clean(`before\n${text}\nafter`);
    expect(kept ?? "").not.toContain(short.slice(6));
  });

  test("refuses its URL form with small escapes", () => {
    const signed = cleanerFor(["k7Qm+2Xw/9Lp4z"]);
    expect(signed("got k7Qm%2b2Xw%2f9Lp4z back")).toBeUndefined();
  });
});

describe("what counts as a credential", () => {
  const token = "sk-ant-oat01-invented-0123456789abcdef";
  const runner = { name: "one", kind: "claude", model: "claude-opus-5" };

  test("a private file's place is kept, and the value beside it masked", () => {
    using host = scratchHost();
    const file = join(host.directory, "linear.token");
    const credentials = credentialsOf(
      runner as Parameters<typeof credentialsOf>[0],
      {
        CLAUDE_CODE_OAUTH_TOKEN: token,
        JIG_MERGE_PRIVATE_PATHS: JSON.stringify([file]),
        JIG_QUOTA_PRIVATE_PATHS: JSON.stringify([
          join(host.directory, "quota"),
        ]),
      },
    );
    const clean = cleanerFor(credentials ?? []);
    const trace = `TypeError: x is undefined\n  at ${host.directory}/attempts/a/app.ts:4\n`;
    expect(clean(trace)).toBe(trace);
    expect(clean(`${token} read from ${file}`)).toBe(`*** read from ${file}`);
  });

  /** The cleaner of a Claude sign-in file with these lines. */
  function signedIn(directory: string, ...lines: string[]) {
    const signIn = join(directory, "claude.env");
    writeFileSync(signIn, `${lines.join("\n")}\n`);
    const credentials = credentialsOf(
      { ...runner, signIn } as Parameters<typeof credentialsOf>[0],
      {},
    );
    return cleanerFor(credentials ?? []);
  }

  test("a variable's name is kept, and its value masked", () => {
    using host = scratchHost();
    const clean = signedIn(
      host.directory,
      `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
      "ANTHROPIC_BASE_URL=https://proxy.example.com/v1",
    );
    const named = "Auth failed: CLAUDE_CODE_OAUTH_TOKEN is invalid";
    expect(clean(named)).toBe(named);
    expect(clean(`CLAUDE_CODE_OAUTH_TOKEN=${token}`)).toBe(
      "CLAUDE_CODE_OAUTH_TOKEN=***",
    );
  });

  test("a proxy's address is kept, and a part of it that could be a key is not", () => {
    using host = scratchHost();
    const key = "Zq81Wx4Ty7Lp0Rm3";
    const clean = signedIn(
      host.directory,
      `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
      `ANTHROPIC_BASE_URL=https://proxy.example.com/anthropic-proxy/${key}/v1`,
    );
    const bare = "getaddrinfo ENOTFOUND proxy.example.com";
    expect(clean(bare)).toBe(bare);
    const plain = signedIn(
      host.directory,
      `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
      "ANTHROPIC_BASE_URL=https://proxy.example.com/v1",
    );
    const refused = "ECONNREFUSED https://proxy.example.com/v1/messages";
    expect(plain(refused)).toBe(refused);
    const keyed = `ECONNREFUSED https://proxy.example.com/anthropic-proxy/${key}/v1`;
    expect(clean(keyed) ?? "").not.toContain(key);
    const given = credentialsOf(runner as Parameters<typeof credentialsOf>[0], {
      CLAUDE_CODE_OAUTH_TOKEN: token,
      ANTHROPIC_BASE_URL: `https://proxy.example.com/${key}`,
    });
    expect(cleanerFor(given ?? [])(keyed) ?? "").not.toContain(key);
  });

  test.each([
    [
      "a run of small letters",
      "/qzkmtrwlxpvbncyhjdgf/v1",
      "qzkmtrwlxpvbncyhjdgf",
    ],
    ["a part before `..`", "/k7Qm2Xw9Lp4z/../v1", "k7Qm2Xw9Lp4z"],
    ["an encoded part", "/k7Qm%2BXw9Lp4z", "k7Qm+Xw9Lp4z"],
    ["a fragment", "/v1#k7Qm2Xw9Lp4z", "k7Qm2Xw9Lp4z"],
  ])(
    "a proxy's key as %s is masked, and the words beside it kept",
    (_what, path, key) => {
      using host = scratchHost();
      const clean = signedIn(
        host.directory,
        `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
        `ANTHROPIC_BASE_URL=https://proxy.example.com/anthropic-proxy${path}`,
      );
      expect(clean(`anthropic-proxy refused ${key}`)).toBe(
        "anthropic-proxy refused ***",
      );
    },
  );

  test.each([
    ["with its padding", "ABCDEFGH12345678=="],
    ["with one sign of padding", "ABCDEFGH1234567="],
  ])("a key file's key %s is masked whole", (_what, key) => {
    using host = scratchHost();
    const signIn = join(host.directory, "key");
    writeFileSync(signIn, `${key}\n`);
    const credentials = credentialsOf(
      { ...runner, kind: "opencode", signIn } as Parameters<
        typeof credentialsOf
      >[0],
      {},
    );
    expect(cleanerFor(credentials ?? [])(`key ${key} refused`)).toBe(
      "key *** refused",
    );
  });

  test("each value in a proxy's query is masked, also as written there", () => {
    const opaque = "Q7m2+X9p4L8z3";
    const given = credentialsOf(runner as Parameters<typeof credentialsOf>[0], {
      CLAUDE_CODE_OAUTH_TOKEN: token,
      ANTHROPIC_BASE_URL: `https://proxy.example.com/?auth=${encodeURIComponent(opaque)}&mode=fast`,
    });
    const clean = cleanerFor(given ?? []);
    expect(clean(`refused ${opaque} for fast mode`) ?? "").not.toContain(
      "X9p4L8z3",
    );
    expect(clean("refused: mode=fast")).toBe("refused: mode=fast");
    const written = encodeURIComponent(opaque).replace(
      /%[0-9A-F]{2}/g,
      (sign) => sign.toLowerCase(),
    );
    expect(clean(`refused ${written}`) ?? "").not.toContain("X9p4L8z3");
    const raw = credentialsOf(runner as Parameters<typeof credentialsOf>[0], {
      ANTHROPIC_BASE_URL: "https://proxy.example.com/?auth=Q7m2%2bX9p4L8z3",
    });
    expect(
      cleanerFor(raw ?? [])("refused Q7m2%2bX9p4L8z3") ?? "",
    ).not.toContain("X9p4L8z3");
  });

  test("a renewed token that begins with = is masked alone", () => {
    using host = scratchHost();
    const signIn = join(host.directory, "claude.env");
    writeFileSync(signIn, "CLAUDE_CODE_OAUTH_TOKEN==renewed-0123456\n");
    const credentials = credentialsOf(
      { ...runner, signIn } as Parameters<typeof credentialsOf>[0],
      {},
    );
    expect(cleanerFor(credentials ?? [])("got =renewed-0123456 back")).toBe(
      "got *** back",
    );
  });

  test("a cause that names the variable keeps its words", async () => {
    using host = scratchHost();
    const signIn = join(host.directory, "claude.env");
    writeFileSync(signIn, `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
    const given = givenTo(
      { ...runner, signIn } as Parameters<typeof givenTo>[0],
      {},
      { failedChecks: [] } as Parameters<typeof givenTo>[2],
    );
    const answer = {
      kind: "refused",
      code: "sign-in",
      reason: `CLAUDE_CODE_OAUTH_TOKEN expired: ${token}`,
    } as EndedRun["answer"];
    await keepFailure(host.ports, host.run({ given, answer }));
    expect(host.failures()[0]?.cause.reason).toBe(
      "CLAUDE_CODE_OAUTH_TOKEN expired: ***",
    );
  });
});

test("the failed tests of each runner are named", () => {
  expect(
    failedTests(
      [
        "(fail) a > b [1.20ms]",
        "FAIL  src/a.test.ts",
        "--- FAIL: TestAdd (0.00s)",
        "  ● suite › adds",
        "  1) [chromium] › a.spec.ts:3:1 › opens ────",
        "FAILED tests/test_a.py::test_b - assert 1 == 2",
        "(pass) c",
      ].join("\n"),
    ),
  ).toEqual([
    "a > b",
    "src/a.test.ts",
    "TestAdd",
    "suite › adds",
    "[chromium] › a.spec.ts:3:1 › opens",
    "tests/test_a.py::test_b",
  ]);
});

test("the command prints each failure with its input", async () => {
  using host = scratchHost();
  await keepFailure(
    { ...host.ports, clock: { ...host.ports.clock, now: Date.now } },
    host.run({}, "words"),
  );
  const file = join(host.directory, "host.json");
  writeFileSync(
    file,
    JSON.stringify({
      ...host.places,
      harness: {
        program: "/bin/false",
        manifestDigest: `sha256:${"a".repeat(64)}`,
        packageDigest: `sha256:${"a".repeat(64)}`,
      },
      repositories: { "acme/app": host.directory },
      execution: {
        model: "claude-opus-5",
        procedure: "do-item",
        minutes: 5,
      },
      git: "/bin/false",
      gh: "/bin/false",
      failureInputDays: 7,
    }),
  );
  const ran = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    MAIN,
    "failures",
    "--config",
    file,
  ]);
  expectSpawnExit(ran, 0, "dispatcher failures");
  const printed = JSON.parse(ran.stdout.toString()) as Record<string, unknown>;
  expect(printed).toMatchObject({
    cause: { code: "ended" },
    input: { agentOutput: { text: "words" } },
  });
  expect(existsSync(String(printed.inputFile))).toBe(true);
});
