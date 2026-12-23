import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HostConfig,
  Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import {
  type LoopPorts,
  runHost,
} from "../../packages/dispatcher/src/host/loop.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { statusReport } from "../../packages/dispatcher/src/host/status.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-account-budgets-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type StatusPayload = Parameters<LoopPorts["hub"]["status"]>[0];
type FeedEvents = Awaited<ReturnType<LoopPorts["hub"]["feed"]>>["events"];

/** `body` runs for a reading of the limits, and not when the host greets. */
function writeHarness(name: string, body: string): HostConfig["harness"] {
  const program = join(scratch, `${name}.sh`);
  writeFileSync(program, `#!/bin/sh\n[ "$1" != stdio ] || exit 1\n${body}\n`, {
    mode: 0o700,
  });
  return {
    program,
    manifestDigest: `sha256:${"a".repeat(64)}`,
    packageDigest: `sha256:${"b".repeat(64)}`,
  };
}

function baseRunner(overrides: Partial<Runner>): Runner {
  return {
    name: "codex-main",
    kind: "codex",
    model: "gpt-6.2-sol",
    procedure: "pickup",
    minutes: 30,
    slots: 1,
    ...overrides,
  };
}

function makeConfig(
  dir: string,
  instance: string,
  harness: HostConfig["harness"],
  runners: readonly Runner[],
): HostConfig {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    instance,
    state: dir,
    harness,
    repositories: {},
    registries: {},
    runners,
    limit: 2,
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
    attempts: join(dir, "attempts"),
    unpublished: join(dir, "unpublished"),
    publisherFile: join(dir, "publisher.json"),
    pauseFile: join(dir, "paused"),
    isPaused: () => false,
  };
}

async function waitFor(label: string, check: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function makeLoopHarness(
  config: HostConfig,
  clock: {
    now(): number;
    sleep(ms: number, signal?: AbortSignal): Promise<void>;
  },
) {
  const statuses: StatusPayload[] = [];
  let polls = 0;
  let wakeFeed: ((events?: FeedEvents) => void) | undefined;
  const ports: LoopPorts = {
    config,
    clock,
    log: () => undefined,
    slots: openSlots(
      join(config.state, `${config.instance}.slots`),
      join(config.state, `${config.instance}.slot.json`),
    ),
    finish: async () => undefined,
    takeOver: async () => undefined,
    hub: {
      feed: async (_cursor: string | null, signal: AbortSignal) => {
        polls += 1;
        const events = await new Promise<FeedEvents>((resolve) => {
          const done = (events: FeedEvents = []) => {
            signal.removeEventListener("abort", aborted);
            wakeFeed = undefined;
            resolve(events);
          };
          const aborted = () => done();
          if (signal.aborted) {
            aborted();
            return;
          }
          wakeFeed = done;
          signal.addEventListener("abort", aborted, { once: true });
        });
        return { cursor: "c1", events };
      },
      status: async (payload: StatusPayload) => {
        statuses.push(payload);
      },
      decline: async () => true,
    } as unknown as LoopPorts["hub"],
  };
  return {
    ports,
    statuses,
    polls: () => polls,
    tickFeed: (events?: FeedEvents) => wakeFeed?.(events),
  };
}

test("an unchanged branch push does not send a status between heartbeats", async () => {
  let paused = true;
  let nowMs = 1_766_340_000_000;
  const config = makeConfig(
    join(scratch, "push-capacity"),
    "host",
    writeHarness("push-capacity", "exit 2"),
    [
      baseRunner({
        name: "claude",
        kind: "claude",
        model: "claude-sonnet-5-5",
      }),
    ],
  );
  const loop = makeLoopHarness(
    { ...config, isPaused: () => paused },
    { now: () => nowMs, sleep: () => Promise.resolve() },
  );
  const stop = new AbortController();
  const done = runHost(loop.ports, stop.signal);
  const push = (streamSeq: number): FeedEvents => [
    {
      kind: "repo.default-branch-moved",
      v: 1,
      id: `event-${streamSeq}`,
      payload: {
        streamSeq,
        repo: "acme/app",
        defaultBranch: "main",
        previousSha: "a".repeat(40),
        newSha: "b".repeat(40),
        observedAtMs: nowMs,
      },
    },
  ];
  const round = async (events: FeedEvents = []) => {
    const polls = loop.polls();
    loop.tickFeed(events);
    await waitFor("the next feed poll", () => loop.polls() > polls);
    // The in-process status port records requests synchronously. Drain the
    // loop's queued status work before inspecting every call.
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const sent = () => loop.statuses.map(({ availableSlots }) => availableSlots);
  try {
    await waitFor("the first feed poll", () => loop.polls() > 0);
    expect(sent()).toEqual([0]);
    paused = false;
    await round(push(1));
    expect(sent()).toEqual([0, 1]);

    nowMs += 29_999;
    await round(push(2));
    expect(sent()).toEqual([0, 1]);

    nowMs += 1;
    await round();
    expect(sent()).toEqual([0, 1, 1]);

    await round(push(3));
    expect(sent()).toEqual([0, 1, 1]);
  } finally {
    stop.abort();
    await done;
  }
});

test("remembers a learned limit across restart and sign-in renewal until its reset", () => {
  const dir = join(scratch, "learned-through-renewal");
  mkdirSync(dir);
  const signIn = join(dir, "opencode.key");
  writeFileSync(signIn, "first");
  const runner = baseRunner({ kind: "opencode", signIn });
  const harness = writeHarness("learned-limit", "exit 2");
  const config = makeConfig(dir, "host", harness, [runner]);
  let nowMs = 1_766_340_000_000;
  const untilMs = nowMs + 13 * 86_400_000;
  const start = () =>
    openRunners({
      config,
      unitSignIn: {},
      clock: { now: () => nowMs, sleep: () => Promise.resolve() },
      elapsed: () => nowMs,
      log: () => undefined,
      changed: () => undefined,
    });

  start().learn(runner, {
    kind: "refused",
    code: "budget-exhausted",
    reason: "Window spent",
    retryAtMs: untilMs,
  });
  nowMs = untilMs - 1;
  const next = start();
  next.lookAgain();
  expect(next.skippedRunners()).toEqual([
    { runner: runner.name, why: "limit", untilMs },
  ]);

  utimesSync(signIn, 1, 1);
  expect(next.isUsable(runner)).toBe(false);
  nowMs = untilMs;
  next.lookAgain();
  expect(next.isUsable(runner)).toBe(true);
  expect(next.skippedRunners()).toEqual([]);
});

test("a reset time far in the future keeps a runner out for a month at most", () => {
  const dir = join(scratch, "far-reset");
  mkdirSync(dir);
  const signIn = join(dir, "opencode.key");
  writeFileSync(signIn, "first");
  const runner = baseRunner({ kind: "opencode", signIn });
  const nowMs = 1_766_340_000_000;
  const start = () =>
    openRunners({
      config: makeConfig(dir, "host", writeHarness("far-reset", "exit 2"), [
        runner,
      ]),
      unitSignIn: {},
      clock: { now: () => nowMs, sleep: () => Promise.resolve() },
      log: () => undefined,
      changed: () => undefined,
    });
  const skipped = [
    { runner: runner.name, why: "limit", untilMs: nowMs + 31 * 86_400_000 },
  ];

  const first = start();
  first.learn(runner, {
    kind: "refused",
    code: "budget-exhausted",
    reason: "Window spent",
    retryAtMs: nowMs + 5 * 365 * 86_400_000,
  });
  expect(first.skippedRunners()).toMatchObject(skipped);
  const next = start();
  next.lookAgain();
  expect(next.skippedRunners()).toMatchObject(skipped);
});

test("restarted host reports earlier account reading with its read time and keeps no secrets on disk", async () => {
  const dir = join(scratch, "restart-case");
  const codexHome = join(dir, "secret-codex-profile");
  const quotaSource = join(dir, "secret-claude-profile");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(quotaSource, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(quotaSource, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-secret-token-value",
        email: "person@example.invalid",
        organizationId: "org_secret_12345",
      },
    }),
    { mode: 0o600 },
  );

  let nowMs = 1_766_340_000_000;
  const clock = {
    now: () => nowMs,
    sleep: () => Promise.resolve(),
  };
  const shortReset = nowMs + 3_600_000;
  const weeklyReset = nowMs + 7 * 86_400_000;
  const callsFile = join(dir, "calls");
  writeFileSync(callsFile, "");
  const readingHarness = writeHarness(
    "restart-read",
    `echo "$2" >> '${callsFile}'
if [ "$2" = "codex" ]; then
  printf '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"short","usedPercent":37,"resetsAtMs":%s},{"name":"weekly","usedPercent":19,"resetsAtMs":%s}]}\\n' '${shortReset}' '${weeklyReset}'
else
  printf '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"weekly","usedPercent":44,"resetsAtMs":%s,"unexpected":"fixture-private-identifier"}]}\\n' '${weeklyReset}'
fi`,
  );
  const runners: Runner[] = [
    baseRunner({
      name: "Codex Main",
      kind: "codex",
      signIn: codexHome,
      reserve: { short: 15 },
    }),
    baseRunner({
      name: "Claude Main",
      kind: "claude",
      model: "claude-sonnet-4-5",
      quotaSource,
      reserve: { weekly: 20 },
      account: { name: "Team Claude", provider: "anthropic", shared: true },
    }),
  ];

  // First run: takes readings without any launch.
  const firstConfig = makeConfig(dir, "host-a", readingHarness, runners);
  const first = makeLoopHarness(firstConfig, clock);
  const stopFirst = new AbortController();
  const firstDone = runHost(first.ports, stopFirst.signal);
  await waitFor("first run reports both account readings", () =>
    first.statuses.some(
      (s) =>
        s.accountBudgets?.length === 2 &&
        s.accountBudgets[0]?.readAtMs === nowMs &&
        s.accountBudgets[1]?.readAtMs === nowMs,
    ),
  );
  stopFirst.abort();
  await firstDone;

  // Check persisted file has private permissions and no credentials, paths, emails, or org IDs.
  const persistedPath = join(dir, "host-a.account-budgets.json");
  expect(statSync(persistedPath).mode & 0o777).toBe(0o600);
  const persistedText = readFileSync(persistedPath, "utf8");
  for (const forbidden of [
    "sk-ant-secret-token-value",
    "person@example.invalid",
    "org_secret_12345",
    "fixture-private-identifier",
    "secret-codex-profile",
    "secret-claude-profile",
    "Team Claude",
  ])
    expect(persistedText).not.toContain(forbidden);

  const callsBeforeRestart = readFileSync(callsFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean).length;
  expect(callsBeforeRestart).toBe(2);

  // Restart 30 seconds later with a harness that fails every read:
  // the very first status report must still carry the earlier readings with original readAtMs,
  // and no immediate re-read should occur within the 4-minute idle reuse interval.
  const originalReadAtMs = nowMs;
  nowMs += 30_000;
  const failingHarness = writeHarness(
    "restart-fail",
    `echo "fail-$2" >> '${callsFile}'; exit 1`,
  );
  const secondConfig = makeConfig(dir, "host-a", failingHarness, runners);
  const second = makeLoopHarness(secondConfig, clock);
  const stopSecond = new AbortController();
  const secondDone = runHost(second.ports, stopSecond.signal);
  await waitFor(
    "restarted host sends initial status",
    () => second.statuses.length >= 1,
  );
  // Give the idle refresh loop a turn to verify it does not re-call within IDLE_READ_MS.
  second.tickFeed();
  await Bun.sleep(40);
  stopSecond.abort();
  await secondDone;

  expect(second.statuses[0]?.accountBudgets).toEqual([
    {
      name: "Codex Main",
      models: ["gpt-6.2-sol"],
      provider: "openai",
      shared: false,
      readAtMs: originalReadAtMs,
      limitUntilMs: null,
      windows: [
        {
          name: "short",
          usedPercent: 37,
          resetsAtMs: shortReset,
          reservePercent: 15,
        },
        {
          name: "weekly",
          usedPercent: 19,
          resetsAtMs: weeklyReset,
          reservePercent: null,
        },
      ],
    },
    {
      name: "Team Claude",
      models: ["claude-sonnet-4-5"],
      provider: "anthropic",
      shared: true,
      readAtMs: originalReadAtMs,
      limitUntilMs: null,
      windows: [
        {
          name: "weekly",
          usedPercent: 44,
          resetsAtMs: weeklyReset,
          reservePercent: 20,
        },
      ],
    },
  ]);
  const callsAfterRestart = readFileSync(callsFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean).length;
  expect(callsAfterRestart).toBe(callsBeforeRestart);
});

test("idle host without launches renews readings on schedule, bounds reads across shared accounts, and keeps prior reading on failure", async () => {
  const dir = join(scratch, "idle-renew");
  const codexHome = join(dir, "codex-shared");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  let nowMs = 1_766_350_000_000;
  const clock = {
    now: () => nowMs,
    sleep: () => Promise.resolve(),
  };
  const reset = nowMs + 86_400_000;
  const callsFile = join(dir, "calls");
  const answerFile = join(dir, "answer.json");
  writeFileSync(callsFile, "");
  const setAnswer = (usedPercent: number | "fail" | "unknown") => {
    if (usedPercent === "fail") {
      writeFileSync(answerFile, "FAIL");
      return;
    }
    if (usedPercent === "unknown") {
      writeFileSync(
        answerFile,
        JSON.stringify({
          schema: "jig-runner-limits/v1",
          state: "unknown",
          resetsAtMs: null,
          reason: "temporary outage",
          windows: [],
        }),
      );
      return;
    }
    writeFileSync(
      answerFile,
      JSON.stringify({
        schema: "jig-runner-limits/v1",
        state: "ok",
        resetsAtMs: null,
        reason: "ok",
        windows: [{ name: "short", usedPercent, resetsAtMs: reset }],
      }),
    );
  };
  setAnswer(22);

  const dynamicHarness = writeHarness(
    "idle-dynamic",
    `echo read >> '${callsFile}'
content=$(cat '${answerFile}')
if [ "$content" = "FAIL" ]; then exit 1; fi
printf '%s\\n' "$content"`,
  );
  // Two Codex runners sharing the same signIn + one unreadable gateway runner.
  const runners: Runner[] = [
    baseRunner({
      name: "Codex A",
      kind: "codex",
      signIn: codexHome,
      reserve: { short: 10 },
    }),
    baseRunner({
      name: "Codex B",
      kind: "codex",
      signIn: codexHome,
      reserve: { short: 25 },
    }),
    baseRunner({
      name: "Gateway",
      kind: "claude",
      model: "claude-sonnet-4-5",
      baseUrl: "https://gateway.invalid",
      account: { name: "Gateway", provider: "openscale", shared: false },
    }),
  ];
  const config = makeConfig(dir, "host-idle", dynamicHarness, runners);
  const loop = makeLoopHarness(config, clock);
  const stop = new AbortController();
  const done = runHost(loop.ports, stop.signal);

  await waitFor(
    "initial idle reading lands",
    () =>
      loop.statuses.at(-1)?.accountBudgets?.[0]?.windows[0]?.usedPercent === 22,
  );
  const count = () =>
    readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length;
  // Shared account read only once; gateway not read.
  expect(count()).toBe(1);
  expect(loop.statuses.at(-1)?.accountBudgets).toHaveLength(2);
  expect(loop.statuses.at(-1)?.accountBudgets?.[0]?.windows[0]).toEqual({
    name: "short",
    usedPercent: 22,
    resetsAtMs: reset,
    reservePercent: 25,
  });
  expect(loop.statuses.at(-1)?.accountBudgets?.[1]).toMatchObject({
    name: "Gateway",
    readAtMs: null,
    windows: [],
  });

  // Multiple feed polls within 4 minutes trigger zero extra reads.
  setAnswer(55);
  for (const delta of [60_000, 60_000, 60_000, 59_000]) {
    nowMs += delta;
    loop.tickFeed();
    await Bun.sleep(20);
  }
  expect(count()).toBe(1);

  // At +240s, the reading renews without any launch.
  nowMs += 1_000;
  const renewedAt = nowMs;
  loop.tickFeed();
  await waitFor(
    "renewed idle reading lands",
    () =>
      loop.statuses.at(-1)?.accountBudgets?.[0]?.windows[0]?.usedPercent === 55,
  );
  expect(count()).toBe(2);
  expect(loop.statuses.at(-1)?.accountBudgets?.[0]?.readAtMs).toBe(renewedAt);

  // A failed read (unknown/empty windows) after another 4 minutes never wipes or zeroes the known reading.
  setAnswer("unknown");
  nowMs += 240_000;
  loop.tickFeed();
  await waitFor("failed read attempted", () => count() === 3);
  await Bun.sleep(30);
  expect(
    loop.statuses.at(-1)?.accountBudgets?.[0]?.windows[0]?.usedPercent,
  ).toBe(55);
  expect(loop.statuses.at(-1)?.accountBudgets?.[0]?.readAtMs).toBe(renewedAt);

  // A non-zero exit after another 4 minutes also keeps the known reading.
  setAnswer("fail");
  nowMs += 240_000;
  loop.tickFeed();
  await waitFor("errored read attempted", () => count() === 4);
  await Bun.sleep(30);
  expect(
    loop.statuses.at(-1)?.accountBudgets?.[0]?.windows[0]?.usedPercent,
  ).toBe(55);
  expect(loop.statuses.at(-1)?.accountBudgets?.[0]?.readAtMs).toBe(renewedAt);

  stop.abort();
  await done;
});

test("a window that has reset since the reading is not reported as still used, live or after restart", async () => {
  const dir = join(scratch, "reset-window");
  const codexHome = join(dir, "codex-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  let nowMs = 1_766_360_000_000;
  const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
  const shortReset = nowMs + 120_000;
  const weeklyReset = nowMs + 7 * 86_400_000;
  const runner = baseRunner({
    name: "Codex Reset",
    kind: "codex",
    signIn: codexHome,
    reserve: { short: 15, weekly: 20 },
  });
  const okHarness = writeHarness(
    "reset-ok",
    `printf '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"short","usedPercent":88,"resetsAtMs":%s},{"name":"weekly","usedPercent":31,"resetsAtMs":%s}]}\\n' '${shortReset}' '${weeklyReset}'`,
  );
  const open = (h: HostConfig["harness"]) =>
    openRunners({
      config: {
        state: dir,
        instance: "host-reset",
        harness: h,
        runners: [runner],
      },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });

  const first = open(okHarness);
  const signal = new AbortController().signal;
  expect(await first.refreshBudgets(signal)).toBe(true);
  const readAt = nowMs;

  // Before reset: both windows reported.
  expect(first.accountBudgets()[0]).toMatchObject({
    readAtMs: readAt,
    windows: [
      {
        name: "short",
        usedPercent: 88,
        resetsAtMs: shortReset,
        reservePercent: 15,
      },
      {
        name: "weekly",
        usedPercent: 31,
        resetsAtMs: weeklyReset,
        reservePercent: 20,
      },
    ],
  });

  // Short window has reset; weekly is still active (live and after restart).
  nowMs = shortReset;
  for (const instance of [first, open(writeHarness("reset-noop", "exit 1"))]) {
    expect(instance.accountBudgets()[0]).toMatchObject({
      readAtMs: readAt,
      windows: [
        {
          name: "short",
          usedPercent: null,
          resetsAtMs: null,
          reservePercent: 15,
        },
        {
          name: "weekly",
          usedPercent: 31,
          resetsAtMs: weeklyReset,
          reservePercent: 20,
        },
      ],
    });
  }

  // Both windows have reset: neither is reported as still used and readAtMs clears.
  nowMs = weeklyReset;
  for (const instance of [
    first,
    open(writeHarness("reset-noop-2", "exit 1")),
  ]) {
    expect(instance.accountBudgets()[0]).toMatchObject({
      readAtMs: null,
      windows: [
        {
          name: "short",
          usedPercent: null,
          resetsAtMs: null,
          reservePercent: 15,
        },
        {
          name: "weekly",
          usedPercent: null,
          resetsAtMs: null,
          reservePercent: 20,
        },
      ],
    });
  }
});

test("corrupt persisted account budget file is ignored safely", () => {
  const dir = join(scratch, "corrupt-file");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "host-corrupt.account-budgets.json");
  writeFileSync(file, "{not valid json", { mode: 0o600 });
  chmodSync(file, 0o600);
  const runner = baseRunner({ name: "Codex Corrupt", kind: "codex" });
  const runners = openRunners({
    config: {
      state: dir,
      instance: "host-corrupt",
      harness: writeHarness("corrupt-noop", "exit 1"),
      runners: [runner],
    },
    unitSignIn: {},
    clock: { now: () => 1_766_370_000_000, sleep: () => Promise.resolve() },
    log: () => undefined,
    changed: () => undefined,
  });
  expect(runners.accountBudgets()[0]).toMatchObject({
    name: "Codex Corrupt",
    readAtMs: null,
    windows: [],
  });
});

test("failed read attempt timestamp persists across quick restarts without replacing prior readings", async () => {
  const dir = join(scratch, "failed-attempt-throttle");
  const codexHome = join(dir, "codex");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  let nowMs = 1_766_380_000_000;
  const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
  const callsFile = join(dir, "calls");
  writeFileSync(callsFile, "");
  const failing = writeHarness(
    "attempt-fail",
    `echo fail >> '${callsFile}'; exit 1`,
  );
  const runner = baseRunner({
    name: "Codex Failing",
    kind: "codex",
    signIn: codexHome,
  });
  const open = () =>
    openRunners({
      config: {
        state: dir,
        instance: "host-fail",
        harness: failing,
        runners: [runner],
      },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
  const count = () =>
    readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length;
  const signal = new AbortController().signal;

  expect(await open().refreshBudgets(signal)).toBe(false);
  expect(count()).toBe(1);

  // Quick restart 30s later must not immediately retry the failed read.
  nowMs += 30_000;
  expect(await open().refreshBudgets(signal)).toBe(false);
  expect(count()).toBe(1);

  // After 4 minutes from the failed attempt, a restarted host retries once.
  nowMs += 210_000;
  expect(await open().refreshBudgets(signal)).toBe(false);
  expect(count()).toBe(2);
});

test("changing unitSignIn CODEX_HOME across restart isolates persisted budgets", async () => {
  const dir = join(scratch, "unit-codex-switch");
  const firstHome = join(dir, "codex-a");
  const secondHome = join(dir, "codex-b");
  mkdirSync(firstHome, { recursive: true, mode: 0o700 });
  mkdirSync(secondHome, { recursive: true, mode: 0o700 });
  const nowMs = 1_766_390_000_000;
  const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
  const reset = nowMs + 3_600_000;
  const runner = baseRunner({ name: "Unit Codex", kind: "codex" });
  const okHarness = writeHarness(
    "unit-codex-ok",
    `printf '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"short","usedPercent":63,"resetsAtMs":%s}]}\\n' '${reset}'`,
  );

  const first = openRunners({
    config: {
      state: dir,
      instance: "host-unit",
      harness: okHarness,
      runners: [runner],
    },
    unitSignIn: { CODEX_HOME: firstHome },
    clock,
    log: () => undefined,
    changed: () => undefined,
  });
  expect(await first.refreshBudgets(new AbortController().signal)).toBe(true);
  expect(first.accountBudgets()[0]?.windows[0]?.usedPercent).toBe(63);

  // Restart with a different CODEX_HOME: must not inherit firstHome's persisted reading.
  const second = openRunners({
    config: {
      state: dir,
      instance: "host-unit",
      harness: writeHarness("unit-codex-fail", "exit 1"),
      runners: [runner],
    },
    unitSignIn: { CODEX_HOME: secondHome },
    clock,
    log: () => undefined,
    changed: () => undefined,
  });
  expect(second.accountBudgets()[0]).toMatchObject({
    readAtMs: null,
    windows: [],
  });
});

test("a budget file that cannot be saved never stops a launch", async () => {
  const dir = join(scratch, "save-held");
  const codexHome = join(dir, "codex");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const nowMs = 1_766_395_000_000;
  const runner = baseRunner({ name: "Codex Held", signIn: codexHome });
  const logs: string[] = [];
  const runners = openRunners({
    config: {
      state: dir,
      instance: "host-held",
      harness: writeHarness(
        "held-ok",
        `printf '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"short","usedPercent":12,"resetsAtMs":${nowMs + 3_600_000}}]}\\n'`,
      ),
      runners: [runner],
    },
    unitSignIn: {},
    clock: { now: () => nowMs, sleep: () => Promise.resolve() },
    log: (event) => logs.push(event),
    changed: () => undefined,
  });
  using lock = new Database(join(dir, "host-held.account-budgets.json.lock"));
  lock.run("BEGIN EXCLUSIVE");
  expect(
    await runners.ready(runner, new AbortController().signal),
  ).toBeDefined();
  expect(logs).toContain("account-budgets-not-saved");
  expect(runners.accountBudgets()[0]?.windows[0]?.usedPercent).toBe(12);
});

test("Claude models sharing a full sign-in keep one last reading when usage access expires", async () => {
  const profile = join(scratch, "full-sign-in");
  mkdirSync(profile);
  const credentials = join(profile, ".credentials.json");
  const start = 1_766_340_000_000;
  let nowMs = start;
  const reset = start + 3_600_000;
  const writeSignIn = (expiresAt: number, refreshToken?: string) =>
    writeFileSync(
      credentials,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fixture-access",
          expiresAt,
          refreshToken,
        },
      }),
      { mode: 0o600 },
    );
  writeSignIn(start + 60_000, "fixture-renewal");
  const first = baseRunner({
    name: "Claude A",
    kind: "claude",
    model: "claude-sonnet-4-5",
    quotaSource: profile,
  });
  const second = {
    ...first,
    name: "Claude B",
    model: "claude-opus-4-6",
    account: {
      name: "Team Claude",
      provider: "anthropic" as const,
      shared: false,
    },
  };
  const harness = writeHarness(
    "full-sign-in",
    `printf '%s\\n' '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"short","usedPercent":73,"resetsAtMs":${reset}}]}'`,
  );
  const config = makeConfig(profile, "usage", harness, [first, second]);
  const open = () =>
    openRunners({
      config,
      unitSignIn: {},
      clock: {
        now: () => nowMs,
        sleep: () => Promise.resolve(),
      },
      log: () => undefined,
      changed: () => undefined,
    });
  const signal = new AbortController().signal;
  expect(await open().refreshBudgets(signal)).toBe(true);
  nowMs = reset + 60_000;
  const expired = open();
  expect(await expired.ready(second, signal)).toEqual({});
  expect(expired.accountBudgets()).toMatchObject([
    {
      name: "Team Claude",
      readAtMs: start,
      noReading: "access-expired",
      models: ["claude-opus-4-6", "claude-sonnet-4-5"],
      windows: [{ name: "short", usedPercent: 73, resetsAtMs: reset }],
    },
  ]);
  writeSignIn(start + 60_000);
  expect(expired.accountBudgets()[0]?.noReading).toBe("sign-in-ended");
});

test("Antigravity models sharing a sign-in use their own quota groups", async () => {
  const profile = join(scratch, "agy-profile");
  mkdirSync(profile);
  const nowMs = 1_766_340_000_000;
  const reset = nowMs + 3_600_000;
  const gemini = baseRunner({
    name: "Gemini",
    kind: "antigravity",
    signIn: profile,
    model: "gemini-flash",
  });
  const claude = {
    ...gemini,
    name: "Third party",
    model: "claude-opus-5-5-high",
  };
  const harness = writeHarness(
    "agy-groups",
    `printf '%s\\n' '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"weekly","group":"gemini","usedPercent":100,"resetsAtMs":${reset}},{"name":"weekly","group":"claude-gpt","usedPercent":20,"resetsAtMs":${reset}}]}'`,
  );
  const config = makeConfig(profile, "usage", harness, [gemini, claude]);
  const runners = openRunners({
    config,
    unitSignIn: {},
    clock: {
      now: () => nowMs,
      sleep: () => Promise.resolve(),
    },
    log: () => undefined,
    changed: () => undefined,
  });
  const signal = new AbortController().signal;
  const reserved = { ...claude, name: "Team Claude", reserve: { weekly: 85 } };
  const sharedGroup = openRunners({
    config: { ...config, runners: [reserved, claude] },
    unitSignIn: {},
    clock: { now: () => nowMs, sleep: () => Promise.resolve() },
    log: () => undefined,
    changed: () => undefined,
  });
  expect(await sharedGroup.ready(reserved, signal)).toBeUndefined();
  expect(await sharedGroup.ready(claude, signal)).toEqual({
    JIG_ANTIGRAVITY_HOME: profile,
  });
  expect(sharedGroup.accountBudgets()[0]?.limitUntilMs).toBeNull();

  expect(await runners.ready(gemini, signal)).toBeUndefined();
  expect(await runners.ready(claude, signal)).toEqual({
    JIG_ANTIGRAVITY_HOME: profile,
  });
  expect(runners.accountBudgets()).toMatchObject([
    {
      windows: [
        { group: "gemini", applies: true, usedPercent: 100 },
        { group: "claude-gpt", applies: true, usedPercent: 20 },
      ],
    },
  ]);
});

test("status drops quotaWaits as soon as an eligible account recovers", async () => {
  const dir = join(scratch, "waits-clear");
  const config = makeConfig(
    dir,
    "waits",
    writeHarness("waits-noop", "exit 1"),
    [],
  );
  const statuses: StatusPayload[] = [];
  const clock = {
    now: () => 1_766_340_000_000,
    sleep: () => Promise.resolve(),
  };
  const stop = new AbortController();
  const report = statusReport(
    {
      hub: {
        status: async (payload: StatusPayload) => {
          statuses.push(payload);
        },
      } as unknown as LoopPorts["hub"],
      clock,
      log: () => undefined,
      config,
    },
    {
      counts: () => ({ totalSlots: 1, availableSlots: 1, activeAttempts: 0 }),
      capacity: () => ({ usableSlots: 1 }),
    },
    stop.signal,
  );
  const untilMs = clock.now() + 3_600_000;
  report.say([{ runner: "Spent", why: "limit", untilMs }]);
  report.place("issue:github.com:1001:12", "Limit reached", untilMs, ["Spent"]);
  await report.ended();
  expect(statuses.at(-1)?.quotaWaits).toEqual([
    { workId: "issue:github.com:1001:12", untilMs },
  ]);
  report.say([]);
  await report.ended();
  expect(statuses.at(-1)?.quotaWaits).toBeUndefined();
});

test("Antigravity limits cache unexpected probe output when configured as an account and never stop a claim", async () => {
  const dir = join(scratch, "agy-cache");
  const profile = join(dir, "agy-home");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const callsFile = join(dir, "calls");
  writeFileSync(callsFile, "");
  const harness = writeHarness(
    "agy-weird",
    `echo read >> '${callsFile}'; printf 'unexpected non-json output\\n'`,
  );
  const runner = baseRunner({
    name: "Gemini",
    kind: "antigravity",
    model: "gemini-flash",
    signIn: profile,
    account: { name: "Antigravity", provider: "google", shared: false },
  });
  const runners = openRunners({
    config: makeConfig(dir, "agy-cache", harness, [runner]),
    unitSignIn: {},
    clock: { now: () => 1_766_340_000_000, sleep: () => Promise.resolve() },
    log: () => undefined,
    changed: () => undefined,
  });
  const signal = new AbortController().signal;
  expect(await runners.refreshBudgets(signal)).toBe(false);
  expect(await runners.ready(runner, signal)).toEqual({
    JIG_ANTIGRAVITY_HOME: profile,
  });
  expect(
    readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean),
  ).toHaveLength(1);
});
