import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import { providerRoutes } from "../../packages/dispatcher/src/host/provider-routes.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";

const runner = (name: string, fields: Partial<Runner> = {}): Runner => ({
  name,
  kind: "claude",
  model: "claude-sonnet",
  procedure: "do-item",
  minutes: 45,
  slots: 4,
  ...fields,
});

test("startup reports Scout pickup refusal and repair warnings without blocking other models", () => {
  const runners = [
    runner("quick", { model: "claude-3-5-haiku-20241022" }),
    runner("dated", { model: "claude-haiku-4-5-20251001" }),
    runner("custom", {
      model: "anthropic/claude-haiku-5-5@revision",
      baseUrl: "https://provider.example/v1",
    }),
    runner("fixer", { kind: "codex", model: "gpt-6-luna", stages: ["repair"] }),
    runner("go", {
      kind: "opencode",
      model: "opencode-go/claude-haiku-5-5#low",
    }),
    runner("other", { model: "claude-local-haiku-tuned", stages: ["pickup"] }),
  ];
  const events: { event: string; details: object | undefined }[] = [];
  openRunners({
    config: {
      harness: { program: "", manifestDigest: "", packageDigest: "" },
      runners,
    },
    unitSignIn: {},
    clock: { now: () => 0, sleep: () => Promise.resolve() },
    log: (event, details) => events.push({ event, details }),
    changed: () => undefined,
  });
  expect(events).toContainEqual({
    event: "runner-pickup-refused",
    details: {
      runner: "quick",
      reason: expect.stringContaining("choose another model"),
    },
  });
  expect(events).toContainEqual({
    event: "runner-repair-warning",
    details: {
      runner: "fixer",
      reason: expect.stringContaining("choose another model"),
    },
  });
  expect(events).not.toContainEqual({
    event: "runner-pickup-refused",
    details: expect.objectContaining({ runner: "fixer" }),
  });
  expect(events).toContainEqual({
    event: "runner-model-unclassified",
    details: {
      runner: "other",
      reason: expect.stringContaining("not classified"),
    },
  });
  const seats = openSeats(
    { runners, limit: 8 },
    () => true,
    () => undefined,
  );
  expect(seats.take()?.runner().name).toBe("other");
  expect(seats.take("quick")).toBeUndefined();
  expect(seats.take("dated")).toBeUndefined();
  expect(seats.take("custom")).toBeUndefined();
  expect(seats.take("go")).toBeUndefined();
  expect(seats.take("fixer", { stage: "repair" })?.runner().name).toBe("fixer");
});

test("routing skips runners outside the stage or pickup tier and explains why", () => {
  const seats = openSeats(
    {
      runners: [
        runner("simple", { stages: ["pickup"], tiers: ["simple"] }),
        runner("frontier", { stages: ["pickup"], tiers: ["complex"] }),
        runner("repair", { stages: ["repair"] }),
      ],
      limit: 8,
    },
    () => true,
    () => undefined,
  );
  const repair = seats.take(undefined, { stage: "repair" });
  expect(repair?.runner().name).toBe("repair");
  expect(repair?.reason()).toContain("simple does not serve repair");
  const pickup = seats.take(undefined, { stage: "pickup", tier: "complex" });
  expect(pickup?.runner().name).toBe("frontier");
  expect(pickup?.reason()).toContain("simple does not serve complex pickups");
  expect(
    seats.take("simple", { stage: "pickup", tier: "complex" }),
  ).toBeUndefined();
});

test("a runner limited to one repository takes no work of another, even when it alone is free", () => {
  const seats = openSeats(
    {
      runners: [
        runner("ours", { repositories: ["acme/app"] }),
        runner("busy", { slots: 1 }),
      ],
      limit: 8,
    },
    () => true,
    () => undefined,
  );
  expect(seats.take("busy", { stage: "pickup" })).toBeDefined();
  for (const stage of ["pickup", "repair", "followup", "review"] as const)
    expect(seats.take(undefined, { stage, repo: "acme/lib" })).toBeUndefined();
  expect(seats.explain(undefined, { stage: "repair", repo: "acme/lib" })).toBe(
    "No agent is available for repair because busy has no free slot, ours does not serve acme/lib.",
  );
  expect(
    seats.take("ours", { stage: "pickup", repo: "acme/lib" }),
  ).toBeUndefined();
  expect(
    seats.take(undefined, { stage: "repair", repo: "acme/app" })?.runner().name,
  ).toBe("ours");
});

test("a runner's stages may differ by repository", () => {
  const seats = openSeats(
    {
      runners: [
        runner("mixed", {
          stages: ["pickup", "repair"],
          repositoryStages: { "acme/lib": ["repair"] },
        }),
      ],
      limit: 8,
    },
    () => true,
    () => undefined,
  );
  const on = (stage: "pickup" | "repair", repo: string) =>
    seats.take(undefined, { stage, repo })?.runner().name;
  expect(on("pickup", "acme/app")).toBe("mixed");
  expect(on("repair", "acme/lib")).toBe("mixed");
  expect(on("pickup", "acme/lib")).toBeUndefined();
  expect(seats.explain(undefined, { stage: "pickup", repo: "acme/lib" })).toBe(
    "No agent is available for pickup because mixed does not serve pickup in acme/lib.",
  );
});

test("a stage cap frees a slot for a different stage and clears when the agent ends", () => {
  const seats = openSeats(
    { runners: [runner("frontier", { stageCaps: { repair: 2 } })], limit: 6 },
    () => true,
    () => undefined,
  );
  const repair = () => seats.take(undefined, { stage: "repair" });
  const first = repair();
  expect(first).toBeDefined();
  expect(repair()).toBeDefined();
  expect(repair()).toBeUndefined();
  expect(seats.take(undefined, { stage: "pickup" })?.runner().name).toBe(
    "frontier",
  );
  first?.agentEnded();
  expect(repair()).toBeDefined();
});

test("a 100/25/0 weighted replay survives a restart and spreads 100 launches", () => {
  const state = mkdtempSync(join(tmpdir(), "jig-runner-routing-"));
  try {
    const config = {
      runners: [
        runner("a", { weight: 100 }),
        runner("b", { weight: 25 }),
        runner("c", { weight: 0 }),
      ],
      limit: 1,
    };
    const open = (file?: string) =>
      openSeats(
        config,
        () => true,
        () => undefined,
        file,
      );
    const replay = (seats: ReturnType<typeof open>, count: number) =>
      Array.from({ length: count }, () => {
        const seat = seats.take(undefined, { stage: "pickup" });
        if (!seat) throw new Error("expected a runner");
        seat.started();
        seat.leave();
        return seat.runner().name;
      });
    const file = join(state, "turns.json");
    const names = [...replay(open(file), 43), ...replay(open(file), 57)];
    expect(names).toEqual(replay(open(), 100));
    expect(names.filter((name) => name === "a").length).toBeGreaterThanOrEqual(
      79,
    );
    expect(names.filter((name) => name === "a").length).toBeLessThanOrEqual(81);
    expect(names).not.toContain("c");
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

const hostOf = (runners: readonly object[]) =>
  parseHostConfig({
    instance: "hub",
    state: "/srv/jig",
    harness: {
      program: "/usr/local/bin/jig",
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"a".repeat(64)}`,
    },
    repositories: { "acme/app": "/srv/app", "acme/lib": "/srv/lib" },
    runners,
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
  });
const written = (fields: object) => ({
  name: "a",
  kind: "claude",
  model: "claude-sonnet",
  procedure: "do-item",
  minutes: 45,
  slots: 2,
  ...fields,
});

test.each([
  ["stages", { stages: [] }],
  ["stages", { stages: ["pickup", "pickup"] }],
  ["stages", { stages: ["steward"] }],
  ["tiers", { tiers: "simple" }],
  ["tiers", { tiers: ["huge"] }],
  ["weight", { weight: -1 }],
  ["weight", { weight: 0.5 }],
  ["weight", { weight: "1" }],
  ["stageCaps", { stageCaps: { steward: 1 } }],
  ["repair", { stageCaps: { repair: 0 } }],
  ["repair", { stageCaps: { repair: 3 } }],
  ["repositories", { repositories: [] }],
  ["repositories", { repositories: ["acme/other"] }],
  ["repositories", { repositories: ["acme/app", "acme/app"] }],
  ["repositoryStages", { repositoryStages: {} }],
  ["repositoryStages", { repositoryStages: { "acme/other": ["repair"] } }],
  ["repositoryStages", { repositoryStages: { "acme/app": ["steward"] } }],
  [
    "repositoryStages",
    {
      repositories: ["acme/app"],
      repositoryStages: { "acme/lib": ["repair"] },
    },
  ],
  ["reserve", { reserve: { weekly: 101 } }],
  ["monthly", { reserve: { monthly: 10 } }],
  ["quotaSource", { quotaSource: "profile" }],
  [
    "quotaSource",
    {
      quotaSource: "/srv/profile",
      baseUrl: "https://provider.example/v1",
      signIn: "/srv/key",
    },
  ],
])("a wrong %s is refused at start by its name: %j", (name, fields) => {
  expect(() => hostOf([written(fields)])).toThrow(name);
});

test("a runner's repositories and their stages are read from the configuration", () => {
  const [read] = hostOf([
    written({
      repositories: ["acme/app", "acme/lib"],
      repositoryStages: { "acme/lib": ["repair", "followup"] },
    }),
  ]).runners;
  expect(read).toMatchObject({
    repositories: ["acme/app", "acme/lib"],
    repositoryStages: { "acme/lib": ["repair", "followup"] },
  });
  expect(() =>
    hostOf([
      written({
        kind: "antigravity",
        model: "gemini-4-neon-high",
        signIn: "/srv/jig/antigravity",
        repositoryStages: { "acme/lib": ["followup"] },
      }),
    ]),
  ).toThrow("repositoryStages");
});

test("a host whose runners all have weight 0 is refused, for it would take nothing", () => {
  expect(() =>
    hostOf([written({ weight: 0 }), written({ name: "b", weight: 0 })]),
  ).toThrow("weight");
  expect(
    hostOf([written({ weight: 0 }), written({ name: "b" })]).runners,
  ).toHaveLength(2);
});

test("Antigravity routes repair rounds only when configured", () => {
  const gemini = {
    kind: "antigravity",
    model: "gemini-4-neon-high",
    signIn: "/srv/jig/antigravity",
  };
  const { runners, limit } = hostOf([
    written({ ...gemini, name: "agy" }),
    written({ name: "claude" }),
  ]);
  const seats = openSeats(
    { runners, limit },
    () => true,
    () => undefined,
  );
  const on = (stage: "pickup" | "repair" | "followup" | "review") =>
    seats.take(undefined, { stage })?.runner().name;
  expect([on("pickup"), on("review")]).toEqual(["agy", "agy"]);
  expect([on("repair"), on("followup")]).toEqual(["claude", "claude"]);
  const repairHost = hostOf([written({ ...gemini, stages: ["repair"] })]);
  const repairSeats = openSeats(
    repairHost,
    () => true,
    () => undefined,
  );
  expect(repairSeats.take(undefined, { stage: "repair" })?.runner().kind).toBe(
    "antigravity",
  );
});

test("why nobody takes the work fits in Work, what may pass first", () => {
  const seats = openSeats(
    {
      runners: [
        ...Array.from({ length: 8 }, (_, n) =>
          runner(`frontier-account-${n}`, { stages: ["pickup"] }),
        ),
        runner("provider", { stages: ["repair"] }),
      ],
      limit: 9,
    },
    ({ name }) => name !== "provider",
    () => undefined,
  );
  const reason = seats.explain(undefined, { stage: "repair" }) ?? "";
  expect(reason.length).toBeLessThanOrEqual(180);
  expect(reason).toStartWith(
    "No agent is available for repair because provider is temporarily unavailable",
  );
});

test("a runner whose reserve cannot be read is taken only when no other can be", () => {
  const seats = openSeats(
    {
      runners: [runner("shared", { slots: 2 }), runner("own", { slots: 1 })],
      limit: 3,
    },
    () => true,
    () => undefined,
    undefined,
    ({ name }) => name === "shared",
  );
  const take = (name?: string) => seats.take(name, { stage: "repair" });
  expect(take()?.runner().name).toBe("own");
  expect(take()?.runner().name).toBe("shared");
  expect(take("shared")?.runner().name).toBe("shared");
});

test("a runner whose weekly limit resets first is preferred within its provider and says so", () => {
  const seats = openSeats(
    {
      runners: [runner("later", { slots: 2 }), runner("sooner", { slots: 2 })],
      limit: 4,
    },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    ({ name }) => (name === "sooner" ? 1_000 : 9_000),
  );
  const seat = seats.take(undefined, { stage: "pickup" });
  expect(seat?.runner().name).toBe("sooner");
  expect(seat?.reason()).toStartWith("Chose sooner for pickup");
  expect(seat?.reason()).toContain("weekly limit resets first");
});

test("unread usage stays last even when its weekly limit resets first", () => {
  const seats = openSeats(
    {
      runners: [runner("shared", { slots: 2 }), runner("own", { slots: 1 })],
      limit: 3,
    },
    () => true,
    () => undefined,
    undefined,
    ({ name }) => name === "shared",
    undefined,
    ({ name }) => (name === "shared" ? 1_000 : 9_000),
  );
  const take = () => seats.take(undefined, { stage: "repair" });
  expect(take()?.runner().name).toBe("own");
  expect(take()?.runner().name).toBe("shared");
});

test("a weekly reset orders runners within a provider, not across providers", () => {
  const seats = openSeats(
    {
      runners: [
        runner("claude"),
        runner("codex", {
          kind: "codex",
          model: "gpt-6.2-sol",
        }),
      ],
      limit: 2,
    },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    ({ name }) => (name === "claude" ? 9_000 : 1_000),
  );
  expect(seats.take(undefined, { stage: "pickup" })?.runner().name).toBe(
    "claude",
  );
});

test("weekly reset preference keeps provider order when another provider sits between peers", () => {
  const runners = [
    runner("claude-later", { slots: 2 }),
    runner("codex", { kind: "codex", model: "gpt-6.2-sol", slots: 2 }),
    runner("claude-sooner", { slots: 2 }),
  ];
  const resets = ({ name }: Runner) =>
    name === "claude-sooner" ? 1_000 : name === "codex" ? 5_000 : 9_000;
  const seats = openSeats(
    { runners, limit: 6 },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    resets,
  );
  const explain = seats.explain(undefined, { stage: "pickup" });
  expect(explain).toStartWith("Chose claude-sooner for pickup");
  expect(explain).toContain("weekly limit resets first");
  const seat = seats.take(undefined, { stage: "pickup" });
  expect(seat?.runner().name).toBe("claude-sooner");
  expect(seat?.reason()).toStartWith("Chose claude-sooner for pickup");
  expect(seat?.reason()).toContain("weekly limit resets first");
});

test("weekly reset preference preserves provider selection for the runners currently available when a slot is occupied", () => {
  const runners = [
    runner("later", { slots: 1 }),
    runner("other", { kind: "codex", model: "gpt-6.2-sol", slots: 1 }),
    runner("sooner", { slots: 1 }),
  ];
  const resets = ({ name }: Runner) =>
    name === "sooner" ? 1_000 : name === "other" ? 5_000 : 9_000;
  const open = (weeklyReset?: (runner: Runner) => number | undefined) =>
    openSeats(
      { runners, limit: 3 },
      () => true,
      () => undefined,
      undefined,
      () => false,
      undefined,
      weeklyReset,
    );

  // Occupying the first choice leaves different free runners with and without reset data.
  const baseline = open();
  expect([
    baseline.take(undefined, { stage: "pickup" })?.runner().name,
    baseline.take(undefined, { stage: "pickup" })?.runner().name,
  ]).toEqual(["later", "other"]);

  const preferred = open(resets);
  expect([
    preferred.take(undefined, { stage: "pickup" })?.runner().name,
    preferred.take(undefined, { stage: "pickup" })?.runner().name,
  ]).toEqual(["sooner", "later"]);

  // Control: with `sooner` occupied in both runs, the same available runners pick the same provider and runner.
  const baselineControl = open();
  expect(
    baselineControl.take("sooner", { stage: "pickup" })?.runner().name,
  ).toBe("sooner");
  expect(
    baselineControl.take(undefined, { stage: "pickup" })?.runner().name,
  ).toBe("later");

  const preferredControl = open(resets);
  expect(
    preferredControl.take("sooner", { stage: "pickup" })?.runner().name,
  ).toBe("sooner");
  expect(
    preferredControl.take(undefined, { stage: "pickup" })?.runner().name,
  ).toBe("later");
});

test("weekly reset preference preserves the weighted provider sequence across completed starts", () => {
  const runners = [
    runner("claude-later", { weight: 3, slots: 2 }),
    runner("codex", {
      kind: "codex",
      model: "gpt-6.2-sol",
      weight: 2,
      slots: 2,
    }),
    runner("claude-sooner", { weight: 1, slots: 2 }),
  ];
  const run = (weeklyReset?: (runner: Runner) => number | undefined) => {
    const seats = openSeats(
      { runners, limit: 4 },
      () => true,
      () => undefined,
      undefined,
      () => false,
      undefined,
      weeklyReset,
    );
    return Array.from({ length: 12 }, () => {
      const seat = seats.take(undefined, { stage: "pickup" });
      if (!seat) throw new Error("expected a runner");
      seat.started();
      seat.leave();
      return seat.runner();
    });
  };
  const baseline = run();
  const preferred = run(({ name }) =>
    name === "claude-sooner" ? 1_000 : name === "codex" ? 5_000 : 9_000,
  );
  expect(preferred.map(({ kind }) => kind)).toEqual(
    baseline.map(({ kind }) => kind),
  );
  expect(
    preferred.filter(({ kind }) => kind === "claude").map(({ name }) => name),
  ).toEqual(Array(8).fill("claude-sooner"));

  // Concurrent unstarted reservations also preserve the provider sequence.
  const open = (weeklyReset?: (runner: Runner) => number | undefined) =>
    openSeats(
      { runners, limit: 4 },
      () => true,
      () => undefined,
      undefined,
      () => false,
      undefined,
      weeklyReset,
    );
  const takeTwo = (seats: ReturnType<typeof open>) => [
    seats.take(undefined, { stage: "pickup" })?.runner(),
    seats.take(undefined, { stage: "pickup" })?.runner(),
  ];
  const basePair = takeTwo(open());
  const prefPair = takeTwo(
    open(({ name }) =>
      name === "claude-sooner" ? 1_000 : name === "codex" ? 5_000 : 9_000,
    ),
  );
  expect(prefPair.map((r) => r?.kind)).toEqual(basePair.map((r) => r?.kind));
  expect(prefPair[0]?.name).toBe("claude-sooner");
});

test("tied earliest weekly resets explain the reset whenever a later or unknown peer is excluded", () => {
  const runners = [runner("first"), runner("second"), runner("later")];
  const resets = ({ name }: Runner) => (name === "later" ? 9_000 : 1_000);
  const seats = openSeats(
    { runners, limit: 4 },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    resets,
  );
  expect(seats.explain(undefined, { stage: "pickup" })).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );
  const seat = seats.take(undefined, { stage: "pickup" });
  expect(seat?.runner().name).toBe("first");
  expect(seat?.reason()).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );

  // When a later peer sits first in list order, tie-breaking still keeps list order among the earliest.
  const laterFirst = openSeats(
    { runners: [runner("later"), runner("first"), runner("second")], limit: 4 },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    resets,
  );
  expect(laterFirst.explain(undefined, { stage: "pickup" })).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );
  const laterSeat = laterFirst.take(undefined, { stage: "pickup" });
  expect(laterSeat?.runner().name).toBe("first");
  expect(laterSeat?.reason()).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );

  // When every peer shares the same reset, no peer is excluded so no reset reason is added.
  const allTied = openSeats(
    { runners: [runner("first"), runner("second")], limit: 4 },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    () => 1_000,
  );
  expect(allTied.explain(undefined, { stage: "pickup" })).toBeUndefined();
  expect(
    allTied.take(undefined, { stage: "pickup" })?.reason(),
  ).toBeUndefined();

  // When a peer has no known reset alongside a peer with a known reset, the known reset wins.
  const mixedKnown = openSeats(
    { runners: [runner("unknown"), runner("known")], limit: 4 },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    ({ name }) => (name === "known" ? 5_000 : undefined),
  );
  expect(mixedKnown.explain(undefined, { stage: "pickup" })).toBe(
    "Chose known for pickup because its weekly limit resets first.",
  );
  const knownSeat = mixedKnown.take(undefined, { stage: "pickup" });
  expect(knownSeat?.runner().name).toBe("known");
  expect(knownSeat?.reason()).toBe(
    "Chose known for pickup because its weekly limit resets first.",
  );

  // With weights configured, tied earliest peers still use the weighted tie-breaker and name the reset.
  const weightedTied = openSeats(
    {
      runners: [
        runner("later", { weight: 2 }),
        runner("first", { weight: 1 }),
        runner("second", { weight: 3 }),
      ],
      limit: 4,
    },
    () => true,
    () => undefined,
    undefined,
    () => false,
    undefined,
    resets,
  );
  const firstWeighted = weightedTied.take(undefined, { stage: "pickup" });
  expect(firstWeighted?.runner().name).toBe("second");
  expect(firstWeighted?.reason()).toBe(
    "Chose second for pickup because its weekly limit resets first.",
  );
  firstWeighted?.started();
  firstWeighted?.leave();
  // Next turn belongs to `later`, so the tie between `first` and `second` falls back to weighted scores (`first`).
  expect(weightedTied.explain(undefined, { stage: "pickup" })).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );
  const secondWeighted = weightedTied.take(undefined, { stage: "pickup" });
  expect(secondWeighted?.runner().name).toBe("first");
  expect(secondWeighted?.reason()).toBe(
    "Chose first for pickup because its weekly limit resets first.",
  );
});

test("a runner's weekly reset is read from its account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-weekly-reset-"));
  try {
    const signIn = (name: string) => {
      const file = join(dir, `${name}.env`);
      writeFileSync(file, `CLAUDE_CODE_OAUTH_TOKEN=${name}\n`);
      return file;
    };
    const base = 2_000_000_000_000;
    const resetOf = (name: string) =>
      base + (name === "sooner" ? 600_000 : 900_000);
    const say = (name: string) =>
      `echo '{"schema":"jig-runner-limits/v1","state":"ok","resetsAtMs":null,"reason":"ok","windows":[{"name":"weekly","usedPercent":20,"resetsAtMs":${resetOf(name)}}]}'`;
    const program = join(dir, "harness");
    writeFileSync(
      program,
      `#!/bin/sh\ncase "$CLAUDE_CODE_OAUTH_TOKEN" in sooner) ${say("sooner")};; later) ${say("later")};; esac\n`,
    );
    chmodSync(program, 0o755);
    const first = runner("sooner", { signIn: signIn("sooner") });
    const second = runner("later", { signIn: signIn("later") });
    const seen = openRunners({
      config: {
        harness: { program, manifestDigest: "", packageDigest: "" },
        runners: [first, second],
      },
      unitSignIn: {},
      clock: { now: () => base, sleep: () => Promise.resolve() },
      log: () => undefined,
      changed: () => undefined,
    });
    const { signal } = new AbortController();
    expect(await seen.ready(first, signal)).toBeDefined();
    expect(await seen.ready(second, signal)).toBeDefined();
    expect(seen.weeklyReset(first)).toBe(resetOf("sooner"));
    expect(seen.weeklyReset(second)).toBe(resetOf("later"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["{", "null", '{"a":"5","b":null}'])(
  "turns that cannot be read start anew: %s",
  (text) => {
    const state = mkdtempSync(join(tmpdir(), "jig-runner-turns-"));
    try {
      const file = join(state, "turns.json");
      writeFileSync(file, text);
      const runners = [runner("a", { weight: 2 }), runner("b", { weight: 1 })];
      const seats = openSeats(
        { runners, limit: 1 },
        () => true,
        () => undefined,
        file,
      );
      const names = Array.from({ length: 3 }, () => {
        const seat = seats.take();
        seat?.started();
        seat?.leave();
        return seat?.runner().name;
      });
      expect(names).toEqual(["a", "b", "a"]);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  },
);

test.each(["pickup", "repair", "review", "followup"] as const)(
  "a %s uses an allowed provider even when the first runner has room",
  (stage) => {
    let secondUsable = true;
    const runners = [
      runner("wrong"),
      runner("allowed", {
        slots: 1,
        account: { provider: "openai", name: "Allowed", shared: false },
      }),
      runner("replacement", {
        account: { provider: "openai", name: "Replacement", shared: false },
      }),
    ];
    const seats = openSeats(
      { runners, limit: 3 },
      ({ name }) => name !== "allowed" || secondUsable,
      () => undefined,
    );
    const route = { stage, allowedProviders: ["openai" as const] };
    expect(seats.take("wrong", route)).toBeUndefined();
    const seat = seats.take(undefined, route);
    expect(seat?.runner().name).toBe("allowed");
    secondUsable = false;
    expect(seat?.move()).toBe(true);
    expect(seat?.runner().name).toBe("replacement");
    seat?.leave();
    expect(seats.take(undefined, { stage })?.runner().name).toBe("wrong");

    const onlyDenied = openSeats(
      { runners: runners.slice(0, 1), limit: 1 },
      () => true,
      () => undefined,
    );
    expect(onlyDenied.take(undefined, route)).toBeUndefined();
    expect(onlyDenied.explain(undefined, route)).toContain(
      "dispatch.allowed_providers",
    );
  },
);

const opencode = (name: string, baseUrl: string, fields?: Partial<Runner>) =>
  runner(name, {
    kind: "opencode",
    model: "sample/model",
    baseUrl,
    ...fields,
  });
const account = {
  provider: "opencode",
  name: "Shared",
  shared: false,
} as const;
const other = { provider: "other", name: "Router", shared: false } as const;
const GO = "https://opencode.ai/zen/go/v1";
const ZEN = "https://opencode.ai/zen/v1";

test.each([
  ["opencode-go", opencode("go", GO)],
  ["opencode-go", opencode("go-account", GO, { account })],
  [
    "opencode-go",
    runner("go-claude", { baseUrl: "https://opencode.ai/zen/go" }),
  ],
  ["opencode", opencode("zen", ZEN)],
  ["opencode", opencode("zen-account", ZEN, { account })],
  ["opencode", opencode("zen-go-model", ZEN, { model: "opencode-go/model" })],
  ["opencode", opencode("near", "https://opencode.ai/zen/gold/v1")],
  ["openrouter", opencode("router", "https://openrouter.ai/api/v1")],
  [
    "openrouter",
    opencode("router-account", "https://openrouter.ai/api/v1", {
      account: other,
    }),
  ],
  ["openscale", opencode("scale", "https://api.openscale.so/v1")],
  ["melious", opencode("melious", "https://api.melious.ai/v1")],
  ["other", opencode("unknown", "https://provider.example/zen/go/v1")],
] as const)(
  "a policy for %s permits its runner only under that name",
  (provider, only) => {
    expect(
      providerRoutes({
        repositories: { "sample/widgets": "/checkout" },
        runners: [only],
      }),
    ).toMatchObject([{ repo: "sample/widgets", pickup: [provider] }]);
    const seats = openSeats(
      { runners: [only], limit: 1 },
      () => true,
      () => undefined,
    );
    const apart = provider === "opencode-go" ? "opencode" : "opencode-go";
    const route = { stage: "pickup" } as const;
    expect(
      seats.take(undefined, { ...route, allowedProviders: [apart] }),
    ).toBeUndefined();
    expect(
      seats
        .take(undefined, { ...route, allowedProviders: [provider] })
        ?.runner().name,
    ).toBe(only.name);
  },
);
