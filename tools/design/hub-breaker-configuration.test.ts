// Scope: the operator's controlled configuration of the circuit breaker
// (design/hub-resilience.md, "One permit per probe"): the safe checks that
// `sources.breakers` declares in the configuration file, as the Hub applies
// them at a start over its recovered storage.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  probeOk,
  probeRequest,
  uniqueRequestId,
  unreachableExhausted,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import {
  type HubClock,
  startDeadline,
} from "../../packages/hub/src/core/clock.ts";
import {
  type GovernedDependencies,
  governedCall,
  runProbe,
} from "../../packages/hub/src/core/governed-call.ts";
import { governance, KEYS } from "../../packages/hub/src/program/sources.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type Fixture = ReturnType<typeof recoveryFixture>;
const KEY = KEYS.deliveries;

/** The configuration file's sources, with what it declares about breakers. */
const sources = (breakers?: unknown) => ({
  github: {
    callsPerHour: 100,
    webhookSecretFiles: ["/hub/webhook-secret"],
    tokenFile: "/hub/github-token",
    repositories: [
      { owner: "example", ownerId: "7", name: "repo", repositoryId: "11" },
    ],
  },
  ...(breakers === undefined ? {} : { breakers }),
});

/** Start one Hub process with the configuration: fence the one before it,
 * recover the storage and build the breaker as the Hub does. */
async function start(
  { anchor, config }: Pick<Fixture, "anchor" | "config">,
  clock: HubClock,
  breakers?: unknown,
) {
  const current = await anchor.readCoordinator(config.instance.instanceId);
  assert(current.ok);
  const recovered = await recoverHubStorage(config, {
    log: anchor,
    coordinator: anchor,
    expectedFence: current.value,
    reason: "reconcile",
    now: clock.wallMs,
  });
  if (!recovered.ok) assert.fail(recovered.code);
  const governed = governance({
    config: readSources(sources(breakers)),
    clock,
    kept: { storage: recovered.value },
  });
  return Object.assign(governed, {
    [Symbol.dispose]: () => recovered.value[Symbol.dispose](),
  });
}

async function record(deps: GovernedDependencies) {
  const read = await deps.store.read(KEY);
  assert(read.ok);
  return read.value;
}

const exhaust = (deps: GovernedDependencies) =>
  governedCall(deps, {
    key: KEY,
    cost: 1,
    requestId: uniqueRequestId("call-attempt"),
    deadline: startDeadline(deps.clock, { allowancesMs: [30_000] }),
    send: () => Promise.resolve(unreachableExhausted),
  });

/** A first process whose configuration declares no safe check holds the key for an operator. */
async function holdForOperator(f: Fixture, clock: HubClock) {
  using first = await start(f, clock, [{ key: KEY, safeCheck: false }]);
  await exhaust(first);
  const held = await record(first);
  expect(held).toMatchObject({ state: "operator", nextProbeAtMs: null });
  return held;
}

test("a start whose configuration registers the safe check makes an operator hold due for its probe", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const held = await holdForOperator(f, clock);

  await clock.advance(1_000);
  using second = await start(f, clock, [{ key: KEY, safeCheck: true }]);
  const due = await record(second);
  expect(due).toMatchObject({
    state: "open",
    failures: 1,
    heldSinceAtMs: held.heldSinceAtMs,
  });
  expect(due.nextProbeAtMs).toBeGreaterThan(clock.wallMs());
  // Only the validated probe closes the hold.
  expect(
    await runProbe(second, probeRequest({ key: KEY, send: probeOk })),
  ).toMatchObject({ failure: { code: "probe-not-due" } });
  await clock.advance((due.nextProbeAtMs ?? 0) - clock.wallMs());
  expect(
    await runProbe(second, probeRequest({ key: KEY, send: probeOk })),
  ).toMatchObject({ value: { applied: true, state: "closed" } });
  expect(await record(second)).toMatchObject({ state: "closed", failures: 0 });
});

test("a start that still declares no safe check leaves the hold for the operator", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  await holdForOperator(f, clock);

  await clock.advance(1_000);
  using second = await start(f, clock, [{ key: KEY, safeCheck: false }]);
  expect(await record(second)).toMatchObject({ state: "operator" });
  expect(
    await runProbe(second, probeRequest({ key: KEY, send: probeOk })),
  ).toMatchObject({ ok: false });
  expect(await record(second)).toMatchObject({ state: "operator" });
});

test.each([
  [
    "an entry with an unknown field",
    [{ key: KEY, safeCheck: true, repair: true }],
  ],
  ["a safe check that is not a boolean", [{ key: KEY, safeCheck: "yes" }]],
  [
    "the same key twice",
    [
      { key: KEY, safeCheck: true },
      { key: KEY, safeCheck: false },
    ],
  ],
  ["an empty list", []],
])("the configuration file is refused with %s", (_, breakers) => {
  expect(() => readSources(sources(breakers))).toThrow();
});

test("a start is refused when an entry names a key the Hub does not register", () => {
  const clock = createScriptedClock();
  expect(() =>
    governance({
      config: readSources(sources([{ key: "no-such-key", safeCheck: true }])),
      clock,
    }),
  ).toThrow("sources.breakers names a key this Hub does not register");
});
