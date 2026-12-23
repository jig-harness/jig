import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  readHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  type StatusPayload,
  writeLimitsHarness,
} from "./dispatcher-loop-fixture.ts";
import { openClaimWorld, WORK_ID } from "./hub-linear-claim-world.ts";
import { makeLinearIssue, REPO } from "./hub-linear-e2e-fixture.ts";

test("reloading a runner routes the next offer while the first attempt runs to completion", async () => {
  using scratch = enrollmentScratch();
  const gate = join(scratch.directory, "finish-worker");
  await using world = await openClaimWorld({}, { gateFile: gate });
  const file = world.hostConfigFile;
  const { execution, ...config } = JSON.parse(readFileSync(file, "utf8"));
  const first = {
    ...execution,
    name: "first",
    kind: "claude",
    stages: ["pickup"],
    slots: 1,
  };
  const second = {
    ...first,
    name: "second",
    stages: ["followup"],
    account: { name: "Second account", provider: "openai" },
  };
  const write = (runners: unknown[]) =>
    writeFileSync(file, JSON.stringify({ ...config, runners }));
  write([first, second]);

  const host = world.host;
  const program = host.config.harness.program;
  const stub = readFileSync(program, "utf8").replace(
    "#!/bin/sh\n",
    '#!/bin/sh\n[ "$1" = stdio ] || exit 2\n',
  );
  writeFileSync(program, stub);
  // Keep the installed stub when rewriting the runner settings.
  config.harness = host.config.harness;

  const samples: StatusPayload[] = [];
  const reload = new EventTarget();
  const ports = {
    ...host.ports,
    hub: {
      ...host.hub,
      status: async (sample: StatusPayload) => {
        await host.hub.status(sample);
        samples.push(sample);
      },
    },
    takeOver: async () => undefined,
    reload: { events: reload, read: () => readHostConfig(file) },
  };
  const stop = new AbortController();
  const done = runHost(ports, stop.signal);
  const started = (runner: string) =>
    host.events.some(
      ({ event, details }) =>
        event === "started" &&
        details &&
        "runner" in details &&
        details.runner === runner,
    );
  try {
    await eventually(
      "the first worker to get its order",
      host.agentRan,
      15_000,
    );
    await eventually("the first pickup and follow-up slots", () =>
      samples.some(
        ({ stageSlots }) =>
          stageSlots?.pickup === 1 && stageSlots.followup === 1,
      ),
    );

    write([
      { ...first, stages: ["review"] },
      { ...second, stages: ["pickup"] },
    ]);
    reload.dispatchEvent(new Event("reload"));
    const sample = await eventually(
      "the new runner report",
      () =>
        samples.find(
          ({ stageSlots, activeAttempts }) =>
            activeAttempts === 1 &&
            stageSlots?.pickup === 2 &&
            stageSlots.followup === 0 &&
            stageSlots.review === 0,
        ),
      5_000,
    );
    expect(sample.runnerProviderRoutes).toEqual([
      {
        repo: REPO,
        pickup: ["openai"],
        repair: [],
        followup: [],
        review: ["anthropic"],
      },
    ]);
    expect(started("first")).toBe(true);
    expect(host.events.some(({ event }) => event === "released")).toBe(false);

    write([
      { ...first, stages: ["pickup"] },
      { ...second, stages: ["unknown"] },
    ]);
    reload.dispatchEvent(new Event("reload"));
    const refused = await eventually("a reason the edit was refused", () =>
      host.events.find(({ event }) => event === "runner-settings-refused"),
    );
    expect(refused.details).toMatchObject({
      reason: expect.stringContaining("stages"),
    });

    world.linear.issues.set("lin-71", makeLinearIssue("lin-71"));
    await world.offerPickup("lin-71");
    const next = await eventually(
      "the second pickup on the reloaded runner",
      () =>
        host.events.find(
          ({ event, details }) =>
            event === "started" &&
            details &&
            "runner" in details &&
            details.runner === "second",
        ),
    );
    expect(next.details).toMatchObject({
      reason: expect.stringMatching(
        /Chose second for pickup.*first does not serve pickup/,
      ),
    });
    writeFileSync(gate, "");
    const released = await eventually(
      "normal release of the first pickup",
      () =>
        host.events.find(
          ({ event, details }) =>
            event === "released" &&
            details &&
            "workId" in details &&
            details.workId === WORK_ID,
        ),
    );
    expect(released.details).toMatchObject({ reason: "completed" });
  } finally {
    writeFileSync(gate, "");
    stop.abort();
    await done;
  }
}, 40_000);

test("reserve holds follow the reserve in force for each attempt", async () => {
  using scratch = enrollmentScratch();
  const nowMs = scratch.clock.now();
  const reset = nowMs + 60_000;
  const reading = {
    schema: "jig-runner-limits/v1",
    state: "ok",
    reason: "Usage read",
    resetsAtMs: null,
    windows: [{ name: "short", resetsAtMs: reset, usedPercent: 70 }],
  };
  const harness = writeLimitsHarness(
    scratch.directory,
    "quota",
    `echo '${JSON.stringify(reading)}'`,
  );
  const first: Runner = {
    name: "first",
    kind: "claude",
    model: "claude-opus-5-5",
    procedure: "do-item",
    minutes: 30,
    slots: 1,
    reserve: { short: 40 },
  };
  let listed: readonly Runner[] = [first];
  const runners = openRunners({
    config: {
      harness,
      get runners() {
        return listed;
      },
    },
    unitSignIn: {},
    clock: scratch.clock,
    log: () => undefined,
    changed: () => undefined,
  });
  const signal = AbortSignal.timeout(5_000);
  expect(await runners.ready(first, signal)).toBeUndefined();
  const changedStage: Runner = { ...first, stages: ["followup"] };
  listed = [changedStage];
  expect(runners.isUsable(changedStage)).toBe(false);

  const changedReserve: Runner = { ...changedStage, reserve: { short: 20 } };
  listed = [changedReserve];
  expect(await runners.ready(changedReserve, signal)).toEqual({});
  expect(runners.skippedRunners()).toEqual([]);
  expect(runners.isUsable(first)).toBe(false);
});

test("reloading default stages preserves room for repository-specific stages", () => {
  const followup: Runner = {
    name: "shared",
    kind: "claude",
    model: "claude-opus-5-5",
    procedure: "do-item",
    minutes: 30,
    slots: 1,
    stages: ["followup"],
    repositoryStages: { [REPO]: ["followup"] },
  };
  let listed: readonly Runner[] = [followup];
  const config = {
    get runners() {
      return listed;
    },
    repositories: { [REPO]: "/checkout", "owner/other": "/other" },
    limit: 1,
  };
  const seats = openSeats(
    config,
    () => true,
    () => undefined,
  );
  expect(seats.stageSlots()).toMatchObject({ pickup: 0, followup: 1 });

  listed = [{ ...followup, stages: ["pickup"] }];
  expect(seats.stageSlots()).toMatchObject({ pickup: 1, followup: 1 });
});
