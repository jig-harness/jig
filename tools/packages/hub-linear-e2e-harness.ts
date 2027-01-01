// Scope: the production attempt path of a host in the Linear test world, with a
// stub harness in place of an agent.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hostLifecycle } from "../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { diskWaits } from "../../packages/dispatcher/src/host/disk-waits.ts";
import { hostAttempts } from "../../packages/dispatcher/src/host/attempt.ts";
import { readHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import type { AttemptRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { HOST_PACKAGE, type openE2eWorld } from "./hub-linear-e2e-world.ts";

const clock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep,
};

/** Executable stub harness that completes the stdio handshake, records the
 * received pickup order, snapshot, and env, and returns a clean refusal so the
 * attempt finishes deterministically without running a real model. A `gateFile`
 * holds the refusal until the file exists, so a test can act during the attempt. */
export function makeStubHarness(
  dir: string,
  packageDigest: string,
  captureFile: string,
  options: {
    readonly code?: string;
    readonly reason?: string;
    readonly gateFile?: string;
  } = {},
): string {
  const scriptPath = join(dir, "stub-harness-impl.ts");
  const wrapperPath = join(dir, "stub-harness");
  const gate = options.gateFile
    ? `const GATE = ${JSON.stringify(options.gateFile)};`
    : "const GATE = undefined;";
  const script = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const DIGEST = ${JSON.stringify(packageDigest)};
const CAPTURE = ${JSON.stringify(captureFile)};
const CODE = ${JSON.stringify(options.code ?? "outside-scope")};
const REASON = ${JSON.stringify(options.reason ?? "stub-captured")};
${gate}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.kind === "harness.handshake") {
    process.stdout.write(JSON.stringify({
      kind: "harness.handshake",
      v: 1,
      id: "a".repeat(32),
      replyTo: frame.id,
      payload: {
        harnessDigest: DIGEST,
        protocolVersion: 1,
        supportedWorkflows: ["pickup", "followup.execute"],
        ready: true,
      },
    }) + "\\n");
  } else if (frame.kind === "pickup.execute") {
    const snapPath = frame.payload.snapshot.snapshotRef;
    const snapshot = JSON.parse(readFileSync(snapPath, "utf8"));
    writeFileSync(CAPTURE, JSON.stringify({
      order: { kind: frame.kind, payload: frame.payload },
      snapshot,
      envValues: Object.values(process.env),
    }));
    while (GATE !== undefined && !existsSync(GATE)) await sleep(10);
    process.stdout.write(JSON.stringify({
      kind: "worker.refused",
      v: 1,
      id: "f".repeat(32),
      replyTo: frame.id,
      payload: {
        workId: frame.payload.workId,
        attempt: frame.payload.attempt,
        code: CODE,
        reason: REASON,
      },
    }) + "\\n");
    break;
  }
}
`;
  writeFileSync(scriptPath, script, { mode: 0o644 });
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${scriptPath}" "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

/** Runner checks for a test that does not depend on a runner's account limits. */
export function stubRunners(): AttemptRunners {
  return {
    isUsable: () => true,
    toolRetryAt: () => undefined,
    canLaunch: () => true,
    accountWaiting: () => false,
    spendCapped: () => undefined,
    spendCapOn: () => undefined,
    keptBackOf: () => undefined,
    capacityUntil: () => undefined,
    ready: async () => ({}),
    start: () => true,
    ended: () => undefined,
    learn: () => undefined,
    savedRefusal:
      (runner: { readonly name: string }) =>
      (said: {
        readonly code: string;
        readonly reason: string;
        readonly retryAtMs?: number;
      }) => ({
        code: said.code,
        reason: said.reason,
        runner: runner.name,
        ...(said.retryAtMs === undefined ? {} : { retryAtMs: said.retryAtMs }),
      }),
  };
}

/** A host that takes the offers of this world as in production. */
export function openAttempts(
  world: Awaited<ReturnType<typeof openE2eWorld>>,
  harness: Parameters<typeof makeStubHarness>[3] = {},
  runnerChecks: Partial<AttemptRunners> = {},
  publisherSleep?: Parameters<typeof hostEffects>[5],
) {
  const capture = join(world.dir, "worker-capture.json");
  const raw = JSON.parse(readFileSync(world.hostConfigFile, "utf8"));
  raw.harness.program = makeStubHarness(
    world.dir,
    raw.harness.packageDigest,
    capture,
    harness,
  );
  writeFileSync(world.hostConfigFile, JSON.stringify(raw));
  const config = readHostConfig(world.hostConfigFile);
  const state = openEnrollmentState(config.state, config.instance);
  const hub = hostHub(state, clock);
  const events: { event: string; details?: object }[] = [];
  const log = (event: string, details?: object) => {
    events.push({ event, ...(details ? { details } : {}) });
  };
  const effects = hostEffects(
    config,
    state.current().hostId,
    hub,
    clock,
    log,
    publisherSleep,
  );
  const shutdown = new AbortController();
  const ports = {
    ...effects,
    config,
    hub,
    disk: diskWaits(log, () => undefined, shutdown.signal),
    slots: openSlots(
      join(config.state, `${config.instance}.attempts`),
      join(config.state, `${config.instance}.attempt.json`),
    ),
    clock,
    log,
  };
  const seats = openSeats(
    config,
    () => true,
    () => undefined,
  );
  const runners = { ...stubRunners(), ...runnerChecks };
  const attemptsFor = (signal: AbortSignal) =>
    hostAttempts(ports, seats, runners, signal);
  const attempts = attemptsFor(shutdown.signal);
  async function newestOffer(signal = shutdown.signal) {
    const feed = await hub.feed(null, signal);
    const offer = feed.events.findLast((e) => e.kind === "work.offered");
    if (offer?.kind !== "work.offered")
      throw new HubFixtureError("No work was offered");
    return offer.payload;
  }
  return {
    config,
    linear: effects.linear,
    /** Claim the newest offer at the Hub, and nothing more. */
    async claimNewest() {
      const offer = await newestOffer();
      const { offerId, workId, evidenceRevision } = offer;
      const { evaluationGeneration, grantRevision } = offer;
      const grant = await hub.claim({
        idempotencyKey: `claim-${offerId}`,
        offerId,
        workId,
        expectedEvidenceRevision: evidenceRevision,
        evaluationGeneration,
        grantRevision,
      });
      return { offer, grant };
    },
    events,
    shutdown,
    hub,
    ports,
    /** Become the host's one process, as after a restart. */
    async takeOver() {
      const host = hostLifecycle(state, HOST_PACKAGE, clock);
      hub.speakAs((await host.restart()).incarnation);
    },
    agentRan: () => existsSync(capture),
    /** The text of the issue that the agent was given. */
    issueText: () =>
      JSON.parse(readFileSync(capture, "utf8")).snapshot.tracker.body as string,
    /** Take the newest offer. A new lifetime can reuse the fixture's journal. */
    async start(signal = shutdown.signal) {
      const current =
        signal === shutdown.signal ? attempts : attemptsFor(signal);
      const taken = await current.take(await newestOffer(signal));
      if (typeof taken === "string") throw new HubFixtureError(taken);
      if ("reason" in taken) throw new HubFixtureError(taken.reason);
      return taken;
    },
    /** Take the newest offer, and wait until its lease is given back. */
    async takeNewest(signal?: AbortSignal) {
      await (await this.start(signal)).ended;
    },
  };
}
