// The host's own side of a rolling upgrade: what it reports, and how `switch`
// takes it out of work before anybody replaces its packages.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostLifecycle } from "../../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { parseHostConfig } from "../../../packages/dispatcher/src/host/config.ts";
import {
  keepReport,
  measureInstalled,
} from "../../../packages/dispatcher/src/host/installed.ts";
import {
  endPauses,
  pauseForSwitch,
} from "../../../packages/dispatcher/src/host/pause.ts";
import { prepareSwitch } from "../../../packages/dispatcher/src/host/switch.ts";
import type { HostClock } from "../../../packages/protocol/src/hub-client.ts";
import {
  HOUR,
  installed,
  next,
  old,
  openRollout,
  operator,
  type World,
} from "./hub-fixture.ts";

const ok = expect.objectContaining({ ok: true });
const DISPATCHER = old.dispatcher.slice("sha256:".length);
const digest = `sha256:${"0".repeat(64)}`;

const configOf = (state: string, extra: object = {}) =>
  parseHostConfig({
    instance: "hub",
    state,
    harness: {
      program: "/nowhere/jig",
      manifestDigest: digest,
      packageDigest: digest,
    },
    repositories: {},
    execution: { model: "claude-opus-5-5", procedure: "do-item", minutes: 5 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
    ...extra,
  });

/** The first host as its dispatcher left it on disk, with `switch` beside it. */
function hostOf({ first, scratch, hub }: World) {
  const config = configOf(join(scratch.directory, "host"), {
    instance: hub.pin.instanceId,
  });
  const stop = new AbortController();
  const events: string[] = [];
  /** What happens while `switch` waits, one turn after the other. */
  const turns: (() => unknown)[] = [];
  /** What happens as each request is signed. The first one is the hello. */
  const requests: (() => void)[] = [];
  const clock: HostClock = {
    now() {
      requests.shift()?.();
      return scratch.clock.now();
    },
    async sleep(ms) {
      scratch.advance(ms);
      const turn = turns.shift();
      assert(turn, "nothing ends this wait");
      await turn();
    },
  };
  const slot = join(config.state, `${config.instance}.attempts`, "one.json");
  return {
    config,
    events,
    turns,
    stop,
    slot: {
      hold() {
        mkdirSync(join(slot, ".."), { recursive: true });
        writeFileSync(slot, '{"phase":"claiming","offer":{},"claim":{}}');
      },
      clear: () => rmSync(slot, { force: true }),
    },
    requests,
    report: () => {
      const { incarnation } = first.host.state.current();
      keepReport(config, { incarnation, installed: installed(old) });
    },
    ask: () =>
      prepareSwitch(config, clock, stop.signal, (event) => events.push(event)),
  };
}

/** A rollout that reserved the first host for the step of its dispatcher. */
async function reserved() {
  const world = await openRollout();
  const { first } = world;
  const job = await world.offered(first, 12);
  expect(await world.begin()).toEqual(ok);
  expect(await job.claim()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  const host = hostOf(world);
  host.report();
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
  return { world, first, job, host };
}

test("switch stops new claims, waits for the work and gets one permission", async () => {
  const { world, job, host } = await reserved();
  await using _world = world;
  host.slot.hold();
  host.turns.push(
    () => {
      expect(host.config.isPaused()).toBe(true);
      host.slot.clear();
    },
    // The attempt is over here, and the Hub has not heard of it yet.
    async () => expect(await job.complete()).toEqual(ok),
  );
  const permission = await host.ask();
  expect(permission).toMatchObject({
    fromStep: "poller",
    toStep: "dispatcher",
    packages: { dispatcher: next.dispatcher, harness: old.harness },
  });
  expect(host.turns).toEqual([]);
  expect(host.events).toEqual([
    "switch-paused",
    "switch-waiting",
    "switch-waiting",
  ]);
  expect(host.config.isPaused()).toBe(true);
  // Asked again, as after a crash, it is the same permission.
  expect(await host.ask()).toMatchObject({
    permissionId: permission.permissionId,
    expiresAtMs: permission.expiresAtMs,
  });
});

test("a claim that crossed the permission is waited for", async () => {
  const { world, job, host } = await reserved();
  await using _world = world;
  expect(await job.complete()).toEqual(ok);
  // An offer that was on its way is claimed while the Hub permits the switch.
  host.requests.push(() => undefined, host.slot.hold);
  host.turns.push(host.slot.clear);
  expect(await host.ask()).toMatchObject({ toStep: "dispatcher" });
  expect([host.requests, host.turns]).toEqual([[], []]);
  expect(host.events).toEqual(["switch-paused", "switch-waiting"]);
});

test("a host that gets no permission goes on as it was", async () => {
  const { world, first, host } = await reserved();
  await using _world = world;
  host.turns.push(() => host.stop.abort());
  expect(await host.ask().catch(String)).toContain("given up");
  expect(host.config.isPaused()).toBe(false);

  const other = hostOf(world);
  other.turns.push(() => world.scratch.advance(HOUR));
  other.slot.hold();
  expect(await other.ask().catch(String)).toContain("reservation ran out");
  expect(other.config.isPaused()).toBe(false);

  // Somebody paused it before, so it stays paused.
  writeFileSync(other.config.pauseFile, "");
  other.slot.clear();
  await world.present();
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
  other.turns.push(() =>
    world.hub.hub.releaseSwitch({ ...operator, hostId: first.hostId }),
  );
  expect(await other.ask().catch(String)).toContain("no such reservation");
  expect(other.config.isPaused()).toBe(true);
});

test("a switch that is stopped shows no permission and ends no other pause", async () => {
  const { world, job, host } = await reserved();
  await using _world = world;
  const paused = () => host.config.isPaused();
  // An operator pauses the host while the command waits.
  host.turns.push(() => {
    writeFileSync(host.config.pauseFile, "");
    host.stop.abort();
  });
  expect(await host.ask().catch(String)).toContain("given up");
  expect(paused()).toBe(true);

  // A second command takes over from the first, which then gives up.
  rmSync(host.config.pauseFile);
  const [one, two] = [hostOf(world), hostOf(world)];
  const gaveUp = Promise.withResolvers<void>();
  one.turns.push(async () => {
    const waiting = two.ask().catch(String);
    await gaveUp.promise;
    one.stop.abort();
    setTimeout(() => two.stop.abort(), 0);
    return waiting;
  });
  two.turns.push(
    () => gaveUp.resolve(),
    () => expect(paused()).toBe(true),
  );
  expect(await one.ask().catch(String)).toContain("given up");

  expect(paused()).toBe(false);

  // Nobody can tell whether a killed command had its permission, so its pause
  // stays until somebody resumes.
  pauseForSwitch(host.config.pauseFile);
  const again = hostOf(world);
  again.turns.push(() => again.stop.abort());
  expect(await again.ask().catch(String)).toContain("given up");
  expect(paused()).toBe(true);
  writeFileSync(host.config.pauseFile, "");
  endPauses(host.config.pauseFile);
  expect(paused()).toBe(false);

  // It is stopped while the Hub permits the switch.
  const last = hostOf(world);
  expect(await job.complete()).toEqual(ok);
  last.requests.push(
    () => undefined,
    () => last.stop.abort(),
  );
  expect(await last.ask().catch(String)).toContain("had permitted it");
  expect(paused()).toBe(false);
});

test("a switch says why it failed after somebody resumed the host", async () => {
  const { world, host } = await reserved();
  await using _world = world;
  host.turns.push(() => {
    endPauses(host.config.pauseFile);
    host.stop.abort();
  });
  expect(await host.ask().catch(String)).toContain("given up");
  expect(host.config.isPaused()).toBe(false);
});

test("a switch that fails does not end the pause of one that was permitted", async () => {
  const { world, job, host } = await reserved();
  await using _world = world;
  const other = hostOf(world);
  other.slot.hold();
  // The other command takes the pause over while the first one waits.
  const took = Promise.withResolvers<void>();
  const permitted = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<unknown>();
  host.turns.push(async () => {
    other.ask().then(failed.resolve, failed.resolve);
    await took.promise;
    other.slot.clear();
    expect(await job.complete()).toEqual(ok);
  });
  other.turns.push(async () => {
    took.resolve();
    await permitted.promise;
    other.stop.abort();
  });
  expect(await host.ask()).toMatchObject({ toStep: "dispatcher" });
  permitted.resolve();
  expect(String(await failed.promise)).toContain("given up");
  expect(host.config.isPaused()).toBe(true);
});

test("switch asks for nothing without a report, a rollout or a reservation", async () => {
  await using world = await openRollout();
  const host = hostOf(world);
  const refusal = () => host.ask().catch(String);
  expect(await refusal()).toContain("has not reported its packages");
  host.report();
  expect(await refusal()).toContain("reserved no step for this host");
  // A dispatcher that is on its way has not said what it runs.
  const { state } = world.first.host;
  const settled = state.current();
  state.write({ ...settled, nextIncarnation: "a".repeat(32) });
  expect(await refusal()).toContain("has not reported its packages");
  state.write(settled);
  await world.first.hello(installed(old), "next");
  expect(await refusal()).toContain("has not reported its packages");
  expect(existsSync(host.config.pauseFile)).toBe(false);

  await using off = await openRollout({ rollout: false });
  const other = hostOf(off);
  other.report();
  expect(await other.ask().catch(String)).toContain("no rolling upgrade");
});

test("a host names its packages to a Hub that asks, and is known to any other", async () => {
  for (const rollout of [true, false]) {
    await using world = await openRollout({ rollout });
    const { first, scratch } = world;
    const { state } = first.host;
    const before = state.current().incarnation;
    const lifecycle = (dispatcher: string) =>
      hostLifecycle(state, dispatcher, scratch.clock, {
        ...installed(old),
        dispatcher: `sha256:${dispatcher}`,
      });
    const said = await lifecycle(DISPATCHER).restart();
    expect(said.fencedIncarnation).toBe(before);
    expect(state.current().incarnation).toBe(said.incarnation);
    expect(said.rollout).toEqual(
      rollout
        ? { generation: 0, step: null, selection: null, reservation: null }
        : undefined,
    );
    // A dispatcher that nobody named is refused by either version.
    await expect(lifecycle("9".repeat(64)).restart()).rejects.toMatchObject({
      code: "version-incompatible",
    });
    expect(state.current().incarnation).toBe(said.incarnation);
  }
});

test("the packages are measured against what the configuration expects", async () => {
  await using world = await openRollout();
  const at = (name: string) => join(world.scratch.directory, name);
  const put = (name: string, content: string) => {
    writeFileSync(at(name), content);
    return `sha256:${createHash("sha256").update(content).digest("hex")}`;
  };
  const packageDigest = put("jig", "the harness");
  const tools = [
    { id: "claude-code", pluginDigest: old.plugin },
    { id: "codex", pluginDigest: next.plugin },
  ];
  const manifestDigest = put(
    "release.json",
    JSON.stringify({ manifest: { tools } }),
  );
  const record = (...ids: string[]) =>
    put(
      "installation.json",
      JSON.stringify({
        harness: { path: at("jig") },
        manifest: { path: at("release.json") },
        tools: ids.map((id) => ({ id })),
      }),
    );
  const measure = (harness: object = {}) =>
    measureInstalled(
      {
        harness: {
          program: at("jig"),
          manifestDigest,
          packageDigest,
          ...harness,
        },
        installation: at("installation.json"),
      },
      DISPATCHER,
    );
  expect(measure).toThrow("cannot be read");
  record("claude-code");
  expect(measure()).toEqual({
    platform: `${process.platform}-${process.arch}`,
    dispatcher: old.dispatcher,
    harness: manifestDigest,
    plugins: { "claude-code": old.plugin },
  });
  expect(() => measure({ packageDigest: digest })).toThrow("The harness at");
  expect(() => measure({ manifestDigest: digest })).toThrow("release manifest");
  record("opencode");
  expect(measure).toThrow("lists no plugin for opencode");
  put("installation.json", "{}");
  expect(measure).toThrow("record cannot be read");
  expect(() => configOf("/x", { installation: "relative" })).toThrow(
    '"installation" is an absolute path',
  );
});
