// Scope: why an account has no reading, as the host finds it and tells it to
// the Hub, also to one that does not know the reasons yet.
import { afterAll, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import {
  CLAUDE_SIGN_IN,
  openRunners,
} from "../../packages/dispatcher/src/host/runners.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-account-reasons-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const { signal } = new AbortController();
let nowMs = 1_000_000;
const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
const RUNNER: Runner = {
  name: "claude",
  kind: "claude",
  model: "claude-opus-5-5",
  procedure: "do-item",
  minutes: 5,
  slots: 1,
};
const said = (cause?: string) =>
  `echo '${JSON.stringify({ schema: "jig-runner-limits/v1", state: "unknown", resetsAtMs: null, reason: "Said so", cause })}'`;

function harness(body: string) {
  const program = join(scratch, "harness");
  writeFileSync(program, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return { program, manifestDigest: "", packageDigest: "" };
}

test("each account says why it has no reading, and a refused sign-in is asked once", async () => {
  const reads = join(scratch, "reason-reads");
  writeFileSync(reads, "");
  const file = join(scratch, "reason-claude.env");
  writeFileSync(file, `${CLAUDE_SIGN_IN}=fixture-refused\n`, { mode: 0o600 });
  const claude: Runner = { ...RUNNER, name: "claude", signIn: file };
  const runners: Runner[] = [
    claude,
    { ...RUNNER, name: "codex", kind: "codex", signIn: join(scratch, "cx") },
    { ...RUNNER, name: "agy", kind: "antigravity" },
    {
      ...RUNNER,
      name: "flat",
      baseUrl: "https://api.openscale.so/anthropic",
    },
    {
      ...RUNNER,
      name: "melious",
      kind: "opencode",
      baseUrl: "https://api.melious.ai/v1",
    },
    { ...RUNNER, name: "strange", baseUrl: "https://notopenscale.so/v1" },
  ];
  const seen = openRunners({
    config: {
      harness: harness(
        `echo "$2" >> ${reads}; case "$2" in claude) ${said("not-permitted")};; *) ${said()};; esac`,
      ),
      runners,
    },
    unitSignIn: {},
    clock,
    log: () => undefined,
    changed: () => undefined,
  });
  const why = () =>
    seen
      .accountBudgets()
      .map(({ name, provider, noReading }) => [name, provider, noReading]);
  const rest = [
    ["flat", "openscale", "no-limit-published"],
    ["melious", "melious", "no-limit-published"],
    ["strange", "other", "no-limit-published"],
  ];
  expect(why()).toEqual([
    ["claude", "anthropic", "not-read-yet"],
    ["codex", "openai", "not-read-yet"],
    ["agy", "google", "not-read-yet"],
    ...rest,
  ]);
  const asked = () =>
    readFileSync(reads, "utf8").split("\n").filter(Boolean).sort();
  const started = nowMs;
  try {
    await seen.refreshBudgets(signal);
    expect(asked()).toEqual(["antigravity", "claude", "codex"]);
    expect(why()).toEqual([
      ["claude", "anthropic", "not-permitted"],
      ["codex", "openai", "read-failed"],
      ["agy", "google", "read-failed"],
      ...rest,
    ]);
    nowMs = started + 300_000;
    await seen.refreshBudgets(signal);
    expect(asked()).toEqual([
      "antigravity",
      "antigravity",
      "claude",
      "codex",
      "codex",
    ]);
    // Another sign-in in the file may be allowed to.
    writeFileSync(`${file}.new`, `${CLAUDE_SIGN_IN}=fixture-other\n`, {
      mode: 0o600,
    });
    renameSync(`${file}.new`, file);
    nowMs = started + 600_000;
    await seen.refreshBudgets(signal);
    expect(asked()).toEqual([
      "antigravity",
      "antigravity",
      "antigravity",
      "claude",
      "claude",
      "codex",
      "codex",
      "codex",
    ]);
  } finally {
    nowMs = started;
  }
});

test("a Hub that knows no reasons still gets the slots and the accounts", async () => {
  using scratch = enrollmentScratch();
  const tried: string[] = [];
  await using hub = await openHub(scratch, "old-reasons", {
    status: (handle) => (input) => {
      tried.push(JSON.stringify(input.message));
      if (tried.at(-1)?.includes("noReading"))
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  await client.status({
    hostSampleSeq: 1,
    sampledAtMs: scratch.clock.now(),
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
    usableSlots: 1,
    accountBudgets: [
      {
        name: "Gateway",
        provider: "openscale",
        shared: false,
        windows: [],
        readAtMs: null,
        limitUntilMs: null,
        noReading: "no-limit-published",
      },
    ],
  });
  expect(tried).toHaveLength(2);
  expect(tried[1]).toContain('"usableSlots":1');
  expect(tried[1]).toContain("Gateway");
  expect(client.acceptsExecutionPlace()).toBe(true);
});

test("a Hub that knows no window duration keeps the rest of the account report", async () => {
  using scratch = enrollmentScratch();
  const tried: string[] = [];
  await using hub = await openHub(scratch, "old-duration", {
    status: (handle) => (input) => {
      tried.push(JSON.stringify(input.message));
      if (tried.at(-1)?.includes("durationMs"))
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  await client.status({
    hostSampleSeq: 1,
    sampledAtMs: scratch.clock.now(),
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
    usableSlots: 1,
    stageSlots: { pickup: 1, repair: 0, review: 0, followup: 0 },
    runnerSettingsRevision: 2,
    runnerProviderRoutes: [
      {
        repo: "sample/widgets",
        pickup: ["google"],
        repair: [],
        review: [],
        followup: [],
      },
    ],
    accountBudgets: [
      {
        name: "Studio",
        provider: "google",
        shared: false,
        readAtMs: scratch.clock.now(),
        limitUntilMs: null,
        windows: [
          {
            name: "short",
            group: "gemini",
            durationMs: 18_000_000,
            usedPercent: 50,
            reservePercent: 10,
            resetsAtMs: scratch.clock.now() + 3_600_000,
          },
        ],
      },
    ],
  });
  expect(tried).toHaveLength(2);
  expect(tried[1]).toContain('"group":"gemini"');
  expect(tried[1]).toContain('"runnerProviderRoutes"');
  expect(tried[1]).toContain('"runnerSettingsRevision":2');
  expect(tried[1]).toContain('"stageSlots"');
  expect(tried[1]).toContain('"reservePercent":10');
  expect(tried[1]).not.toContain("durationMs");
  expect(client.acceptsExecutionPlace()).toBe(true);
});

test("an OpenCode Go account reports its three windows, and says when it could not read them", async () => {
  const plain: Runner = {
    ...RUNNER,
    name: "go-broken",
    kind: "opencode",
    model: "opencode-go/kimi-k2",
    signIn: join(scratch, "go-broken.key"),
    baseUrl: "https://opencode.ai/zen/go/v1",
  };
  const go: Runner = {
    ...plain,
    name: "go",
    signIn: join(scratch, "go.key"),
    reserve: { weekly: 30 },
  };
  const broken = plain;
  const zen: Runner = {
    ...plain,
    name: "zen",
    signIn: join(scratch, "zen.key"),
    baseUrl: "https://opencode.ai/zen/v1",
  };
  const reset = (hours: number) => nowMs + hours * 3_600_000;
  const windows = [
    { name: "short", usedPercent: 15, resetsAtMs: reset(2) },
    {
      name: "weekly",
      usedPercent: 40,
      resetsAtMs: reset(50),
      durationMs: 7 * 86_400_000,
    },
    { name: "monthly", usedPercent: 12, resetsAtMs: reset(400) },
  ];
  const reading = JSON.stringify({
    schema: "jig-runner-limits/v1",
    state: "ok",
    resetsAtMs: null,
    reason: "read",
    windows,
  });
  const seen = openRunners({
    config: {
      harness: harness(
        `case "$JIG_OPENCODE_KEY_FILE" in *go.key) echo '${reading}';; *go-broken.key) exit 1;; *) ${said()};; esac`,
      ),
      runners: [go, broken, zen],
    },
    unitSignIn: {},
    clock,
    log: () => undefined,
    changed: () => undefined,
  });
  for (const runner of [go, broken, zen])
    expect(await seen.ready(runner, signal)).toBeDefined();
  expect(seen.accountBudgets()).toEqual([
    {
      name: "go",
      provider: "opencode",
      shared: false,
      models: [go.model],
      readAtMs: nowMs,
      limitUntilMs: null,
      windows: [
        {
          name: "short",
          usedPercent: 15,
          resetsAtMs: reset(2),
          reservePercent: null,
        },
        {
          name: "weekly",
          usedPercent: 40,
          resetsAtMs: reset(50),
          durationMs: 7 * 86_400_000,
          reservePercent: 30,
        },
        {
          name: "monthly",
          usedPercent: 12,
          resetsAtMs: reset(400),
          reservePercent: null,
        },
      ],
    },
    {
      name: "go-broken",
      provider: "opencode",
      shared: false,
      models: [go.model],
      readAtMs: null,
      limitUntilMs: null,
      windows: [],
      noReading: "read-failed",
    },
    {
      name: "zen",
      provider: "opencode",
      shared: false,
      models: [go.model],
      readAtMs: null,
      limitUntilMs: null,
      windows: [],
      noReading: "no-limit-published",
    },
  ]);
});

test("a Hub that knows no monthly window keeps the rest of the account report", async () => {
  using scratch = enrollmentScratch();
  const tried: string[] = [];
  await using hub = await openHub(scratch, "old-monthly", {
    status: (handle) => (input) => {
      tried.push(JSON.stringify(input.message));
      if (tried.at(-1)?.includes('"monthly"'))
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  const resetsAtMs = scratch.clock.now() + 3_600_000;
  await client.status({
    hostSampleSeq: 1,
    sampledAtMs: scratch.clock.now(),
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
    usableSlots: 1,
    stageSlots: { pickup: 1, repair: 0, review: 0, followup: 0 },
    accountBudgets: [
      {
        name: "Go",
        provider: "opencode",
        shared: false,
        readAtMs: scratch.clock.now(),
        limitUntilMs: null,
        windows: [
          {
            name: "weekly",
            usedPercent: 40,
            reservePercent: 30,
            resetsAtMs,
          },
          {
            name: "monthly",
            usedPercent: 12,
            reservePercent: null,
            resetsAtMs,
          },
        ],
      },
    ],
  });
  expect(tried).toHaveLength(2);
  expect(tried[1]).toContain('"name":"weekly"');
  expect(tried[1]).toContain('"reservePercent":30');
  expect(tried[1]).toContain('"stageSlots"');
  expect(tried[1]).not.toContain('"monthly"');
  expect(client.acceptsExecutionPlace()).toBe(true);
});

test("a Hub that knows window durations but no monthly window keeps the durations", async () => {
  using scratch = enrollmentScratch();
  const tried: string[] = [];
  await using hub = await openHub(scratch, "old-monthly-durations", {
    status: (handle) => (input) => {
      tried.push(JSON.stringify(input.message));
      if (tried.at(-1)?.includes('"monthly"'))
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  const resetsAtMs = scratch.clock.now() + 3_600_000;
  await client.status({
    hostSampleSeq: 1,
    sampledAtMs: scratch.clock.now(),
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
    usableSlots: 1,
    stageSlots: { pickup: 1, repair: 0, review: 0, followup: 0 },
    accountBudgets: [
      {
        name: "Claude",
        provider: "anthropic",
        shared: false,
        readAtMs: scratch.clock.now(),
        limitUntilMs: null,
        windows: [
          {
            name: "weekly",
            usedPercent: 20,
            reservePercent: null,
            resetsAtMs,
            durationMs: 604_800_000,
          },
        ],
      },
      {
        name: "Go",
        provider: "opencode",
        shared: false,
        readAtMs: scratch.clock.now(),
        limitUntilMs: null,
        windows: [
          {
            name: "monthly",
            usedPercent: 12,
            reservePercent: null,
            resetsAtMs,
          },
        ],
      },
    ],
  });
  expect(tried).toHaveLength(2);
  expect(tried[1]).not.toContain('"monthly"');
  expect(tried[1]).toContain('"durationMs":604800000');
  expect(client.acceptsExecutionPlace()).toBe(true);
});

test("an idle OpenCode Go account is read again, and no other OpenCode address is taken for Go", async () => {
  const reads = join(scratch, "go-idle-reads");
  writeFileSync(reads, "");
  const go: Runner = {
    ...RUNNER,
    name: "go-idle",
    kind: "opencode",
    model: "opencode-go/kimi-k2",
    signIn: join(scratch, "go-idle.key"),
    baseUrl: "https://opencode.ai/zen/go/v1",
  };
  const zen: Runner = {
    ...go,
    name: "zen-idle",
    signIn: join(scratch, "zen-idle.key"),
    baseUrl: "https://opencode.ai/zen/v1",
  };
  const elsewhere: Runner = {
    ...go,
    name: "elsewhere",
    signIn: join(scratch, "elsewhere.key"),
    baseUrl: "https://gateway.example/zen/go/v1",
    account: { name: "Elsewhere", provider: "opencode", shared: false },
  };
  const reading = JSON.stringify({
    schema: "jig-runner-limits/v1",
    state: "ok",
    resetsAtMs: null,
    reason: "read",
    windows: [
      { name: "weekly", usedPercent: 20, resetsAtMs: nowMs + 86_400_000 },
    ],
  });
  const seen = openRunners({
    config: {
      harness: harness(
        `basename "$JIG_OPENCODE_KEY_FILE" >> ${reads}; echo '${reading}'`,
      ),
      runners: [go, zen, elsewhere],
    },
    unitSignIn: {},
    clock,
    log: () => undefined,
    changed: () => undefined,
  });
  const started = nowMs;
  try {
    expect(await seen.refreshBudgets(signal)).toBe(true);
    nowMs = started + 300_000;
    await seen.refreshBudgets(signal);
    expect(readFileSync(reads, "utf8")).toBe("go-idle.key\ngo-idle.key\n");
    expect(
      seen
        .accountBudgets()
        .map(({ name, readAtMs, noReading }) => [name, readAtMs, noReading]),
    ).toEqual([
      ["go-idle", nowMs, undefined],
      ["zen-idle", null, "no-limit-published"],
      ["Elsewhere", null, "no-limit-published"],
    ]);
    // A reading the gateway gives anyway is not shown as OpenCode Go's.
    expect(await seen.ready(elsewhere, signal)).toBeDefined();
    expect(seen.accountBudgets()[2]).toMatchObject({
      windows: [],
      noReading: "no-limit-published",
    });
  } finally {
    nowMs = started;
  }
});
