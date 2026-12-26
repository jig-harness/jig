// Scope: after a Hub restore, a dispatcher that was never restarted greets the
// Hub again on its own, stops any pre-restore attempt without repeating work,
// and claims new work once quarantine ends.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { hostLifecycle } from "../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import {
  type Grant,
  hostHub,
  isDisowned,
  type Renewal,
} from "../../packages/dispatcher/src/host/hub.ts";
import {
  keepLease,
  untilSettled,
} from "../../packages/dispatcher/src/host/lease.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { isHostStatusReply } from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;

const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

function gitRepo(cwd: string) {
  const git = requireUnshimmedGit();
  const bare = join(cwd, "origin.git");
  const repo = join(cwd, "repo");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const runGit = (args: readonly string[], dir: string) => {
    const res = Bun.spawnSync([git, ...args], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(res, 0, `git ${args[0]}`);
    return res.stdout.toString().trim();
  };
  runGit(["init", "--bare", "-b", "main"], bare);
  runGit(["init", "-b", "main"], repo);
  runGit(["config", "user.email", "test@example.com"], repo);
  runGit(["config", "user.name", "test"], repo);
  runGit(["commit", "--allow-empty", "-m", "init"], repo);
  runGit(["remote", "add", "origin", bare], repo);
  runGit(["push", "-u", "origin", "main"], repo);
  const sha = runGit(["rev-parse", "HEAD"], repo);
  return { git, repo, sha };
}

function writeGhStub(cwd: string) {
  const gh = join(cwd, "gh-stub.sh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
num="\${@: -1}"
num="\${num##*/}"
printf '{"number":%s,"state":"open","title":"Sample","body":"Body","repository_url":"https://api.github.com/repos/example-owner/sample","labels":[]}\\n' "$num"
`,
  );
  chmodSync(gh, 0o755);
  return gh;
}

const HARNESS_DIGEST = `sha256:${"c".repeat(64)}`;
const MANIFEST_DIGEST = `sha256:${"d".repeat(64)}`;

function writeHarnessStub(cwd: string, launches: string) {
  const harness = join(cwd, "harness-stub.ts");
  writeFileSync(
    harness,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "limits") {
  process.stderr.write("Error: Unexpected option or subcommand: \`limits\`.");
  process.exit(2);
}
const digest = ${JSON.stringify(HARNESS_DIGEST)};
const manifest = ${JSON.stringify(MANIFEST_DIGEST)};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.kind === "harness.handshake") {
      process.stdout.write(JSON.stringify({
        kind: "harness.handshake",
        v: 1,
        id: crypto.randomUUID(),
        replyTo: msg.id,
        payload: {
          protocolVersion: 1,
          harnessDigest: digest,
          supportedWorkflows: ["pickup"],
          ready: true,
        },
      }) + "\\n");
    } else if (msg.kind === "pickup.execute") {
      appendFileSync(${JSON.stringify(launches)}, msg.payload.workId + "\\n");
    } else if (msg.kind === "worker.cancel") {
      process.exit(0);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  chmodSync(harness, 0o755);
  return {
    program: harness,
    manifestDigest: MANIFEST_DIGEST,
    packageDigest: HARNESS_DIGEST,
  };
}

async function waitFor(
  check: () => boolean,
  label: string,
  dump?: () => unknown,
  timeoutMs = 15_000,
) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error(
    `Timed out waiting for ${label}: ${JSON.stringify(dump?.())}`,
  );
}

async function openRestorableSetup(
  program: Parameters<Parameters<typeof withProgram>[0]>[0],
) {
  const { cwd, config, clock } = program;
  const logPath = join(dirname(config.databasePath), "recovery-log.sqlite");
  const apis = await openSources(config.instanceId);
  const sources = sourcesConfig(cwd, apis.registry);
  const overrides = { ...logAt(logPath), sources };
  const start = { ...apis.start, overrides };
  const startedAtMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  clock.freeze(startedAtMs);
  const stateDir = join(cwd, "state");
  const backup = join(cwd, "backup.sqlite");
  const hostClock = {
    now: () => clock.now(),
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 200)),
  };
  const digest = config.expectedPackageDigest.replace(/^sha256:/, "");
  return {
    apis,
    overrides,
    start,
    startedAtMs,
    stateDir,
    backup,
    hostClock,
    digest,
  };
}

test("renewing a pre-restore lease with the same incarnation and new generation returns grant-stale", async () => {
  await withProgram(async (program) => {
    const { config, clock, run, runBeside, serve, enrollment } = program;
    const {
      apis,
      overrides,
      start,
      startedAtMs,
      stateDir,
      backup,
      hostClock,
      digest,
    } = await openRestorableSetup(program);
    let lease:
      | Awaited<ReturnType<ReturnType<typeof hostHub>["claim"]>>
      | undefined;
    try {
      run("provision", overrides);
      await serve(async ({ host }) => {
        clock.freeze(startedAtMs + HOLD_MS);
        apis.open([{ number: 10 }, { number: 11 }]);
        const programs = enrollment(host, REPO);
        await programs.join();
        await programs.administer(["dispatch", `${REPO}#10`]);
        const state = openEnrollmentState(stateDir, config.instanceId);
        const hub = hostHub(state, hostClock);
        const batch = await hub.feed(null, new AbortController().signal);
        const offered = batch.events.find((e) => e.kind === "work.offered");
        expect(offered?.kind).toBe("work.offered");
        if (offered?.kind === "work.offered") {
          lease = await hub.claim({
            idempotencyKey: `claim:${crypto.randomUUID()}`,
            offerId: offered.payload.offerId,
            workId: offered.payload.workId,
            expectedEvidenceRevision: offered.payload.evidenceRevision,
            evaluationGeneration: offered.payload.evaluationGeneration,
            grantRevision: offered.payload.grantRevision,
          });
        }
        expect(lease).toBeDefined();
        run("backup", overrides, undefined, [backup]);
      }, start);

      for (const suffix of ["", "-wal", "-shm"])
        rmSync(config.databasePath + suffix, { force: true });
      copyFileSync(backup, config.databasePath);
      const restoredRun = await runBeside("restore", start);
      expectSpawnExit(restoredRun, 0, "restore");
      const { restored } = JSON.parse(restoredRun.stdout) as {
        restored: { quarantineEndsAtMs: number };
      };

      await serve(async ({ host }) => {
        clock.freeze(restored.quarantineEndsAtMs + 1_000);
        const state = openEnrollmentState(stateDir, config.instanceId);
        const lifecycle = hostLifecycle(state, digest, hostClock);
        const hub = hostHub(state, hostClock, {
          greet: (incarnation) =>
            lifecycle.greet(incarnation).then(() => undefined),
        });
        // First request after restore is `renew` (same incarnation, before feed).
        // Hub returns `grant-stale` for the pre-restore lease AND hostHub greets
        // to update state to epoch 1, generation 2.
        assert(lease);
        const firstRenewal = await hub.renew(lease);
        expect(firstRenewal.status).toBe("grant-stale");
        expect(state.current()).toMatchObject({
          recoveryEpoch: 1,
          authorityGeneration: 2,
        });
        // A second renewal with the SAME incarnation and UPDATED generation 2
        // MUST STILL return `grant-stale` for the generation-1 lease!
        const secondRenewal = await hub.renew(lease);
        expect(secondRenewal.status).toBe("grant-stale");

        // Also prove that when `claim` itself is the first request after a
        // restore (using a fresh hostHub still at epoch 0 / gen 1), hostHub
        // auto-greets and retries `grant-stale` transparently.
        await enrollment(host, REPO).administer(["dispatch", `${REPO}#11`]);
        const batch = await hub.feed(null, new AbortController().signal);
        const offered11 = batch.events.find(
          (e) =>
            e.kind === "work.offered" &&
            e.payload.workId === "issue:github.com:1001:11",
        );
        expect(offered11?.kind).toBe("work.offered");
        state.write({
          ...state.current(),
          recoveryEpoch: 0,
          authorityGeneration: 1,
        });
        const staleHub = hostHub(state, hostClock, {
          greet: (incarnation) =>
            lifecycle.greet(incarnation).then(() => undefined),
        });
        if (offered11?.kind === "work.offered") {
          const granted11 = await staleHub.claim({
            idempotencyKey: `claim:${crypto.randomUUID()}`,
            offerId: offered11.payload.offerId,
            workId: offered11.payload.workId,
            expectedEvidenceRevision: offered11.payload.evidenceRevision,
            evaluationGeneration: offered11.payload.evaluationGeneration,
            grantRevision: offered11.payload.grantRevision,
          });
          expect(granted11.workId).toBe("issue:github.com:1001:11");
          expect(granted11.authorityGeneration).toBe(2);
          expect(state.current()).toMatchObject({
            recoveryEpoch: 1,
            authorityGeneration: 2,
          });
        }

        // Direct `hub.client.signed` callers (such as switch, merge-send and
        // effects) pass `hub.self()` before `signed` runs; verify `client.signed`
        // refreshes the signer and retries `grant-stale` after a restore too.
        state.write({
          ...state.current(),
          recoveryEpoch: 0,
          authorityGeneration: 1,
        });
        const signedHub = hostHub(state, hostClock, {
          greet: (incarnation) =>
            lifecycle.greet(incarnation).then(() => undefined),
        });
        const staleSigner = signedHub.self();
        expect(staleSigner.authorityGeneration).toBe(1);
        const statusMessage = {
          kind: "host.status",
          v: 1,
          id: crypto.randomUUID(),
          payload: {
            hostSampleSeq: 1,
            sampledAtMs: clock.now(),
            totalSlots: 2,
            availableSlots: 2,
            activeAttempts: 0,
            degraded: false,
            accountWalls: [],
          },
        };
        const statusReply = await signedHub.client.signed(
          "/v1/status",
          statusMessage,
          staleSigner,
          isHostStatusReply,
        );
        expect(statusReply.kind).toBe("host.status.recorded");
        expect(state.current()).toMatchObject({
          recoveryEpoch: 1,
          authorityGeneration: 2,
        });
      }, start);
    } finally {
      await apis[Symbol.asyncDispose]();
    }
  });
}, 60_000);

test("a never-restarted dispatcher greets the restored Hub on its own, ends pre-restore work, and claims new work after quarantine", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    const {
      apis,
      overrides,
      start,
      startedAtMs,
      stateDir,
      backup,
      hostClock,
      digest,
    } = await openRestorableSetup(program);

    const { git, repo, sha } = gitRepo(cwd);
    apis.state.base = sha;
    const gh = writeGhStub(cwd);
    const launches = join(cwd, "launches.log");
    const harness = writeHarnessStub(cwd, launches);

    const events: Array<{
      event: string;
      details?: Record<string, unknown> | undefined;
    }> = [];
    const shutdown = new AbortController();
    let loopPromise: Promise<boolean> | undefined;
    let launchCalls = 0;

    try {
      run("provision", overrides);
      await serve(async ({ host }) => {
        clock.freeze(startedAtMs + HOLD_MS);
        apis.open([{ number: 10 }, { number: 11 }]);
        const programs = enrollment(host, REPO);
        await programs.join();

        const state = openEnrollmentState(stateDir, config.instanceId);
        const lifecycle = hostLifecycle(state, digest, hostClock);
        const hub = hostHub(state, hostClock, {
          greet: (incarnation) =>
            lifecycle.greet(incarnation).then(() => undefined),
        });
        const hostConfig: HostConfig = {
          instance: config.instanceId,
          state: stateDir,
          attempts: join(cwd, "attempts"),
          unpublished: join(cwd, "unpublished"),
          pauseFile: join(cwd, "paused"),
          isPaused: () => false,
          limit: 1,
          runners: [
            {
              name: "stub",
              kind: "claude",
              model: "claude-sonnet-4-5",
              procedure: "do-item",
              minutes: 10,
              slots: 1,
              weight: 1,
            },
          ],
          repositories: { [REPO]: repo },
          registries: {},
          git,
          gh,
          harness,
          publisherFile: join(cwd, "publisher.json"),
        };
        const slots = openSlots(
          join(stateDir, "attempts"),
          join(stateDir, "attempt.json"),
        );
        loopPromise = runHost(
          {
            config: hostConfig,
            hub,
            slots,
            ownIssues: async () => new Set(),
            clock: hostClock,
            log: (event, details) =>
              events.push({
                event,
                details: details as Record<string, unknown> | undefined,
              }),
            async takeOver() {
              const { incarnation } = await lifecycle.restart();
              hub.speakAs(incarnation);
            },
            finish: async () => undefined,
            ledger: {
              async perform(_lease, _effect, handOver) {
                launchCalls++;
                await handOver();
                return { state: "running" };
              },
              exited: async () => undefined,
              recover: async () => undefined,
            },
          },
          shutdown.signal,
        );
        await waitFor(
          () => events.some((e) => e.event === "following"),
          "following",
          () => events,
        );

        // Dispatch issue #10 before restore and wait until the dispatcher claims it.
        await programs.administer(["dispatch", `${REPO}#10`]);
        await waitFor(
          () =>
            events.some(
              (e) =>
                e.event === "claimed" &&
                e.details?.workId === "issue:github.com:1001:10",
            ),
          "claimed #10",
          () => events,
        );
        run("backup", overrides, undefined, [backup]);
        expect(state.current()).toMatchObject({
          recoveryEpoch: 0,
          authorityGeneration: 1,
        });
      }, start);

      // Stop Hub, restore from backup (advances epoch 0->1, generation 1->2),
      // while the dispatcher loop keeps running without a restart.
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(config.databasePath + suffix, { force: true });
      copyFileSync(backup, config.databasePath);
      const restoredRun = await runBeside("restore", start);
      expectSpawnExit(restoredRun, 0, "restore");
      const { restored } = JSON.parse(restoredRun.stdout) as {
        restored: {
          recoveryEpoch: number;
          authorityGeneration: number;
          quarantineEndsAtMs: number;
        };
      };
      expect(restored.recoveryEpoch).toBe(1);
      expect(restored.authorityGeneration).toBe(2);

      const state = openEnrollmentState(stateDir, config.instanceId);
      await serve(async ({ host }) => {
        // Even during quarantine, the running dispatcher greets on its own!
        await waitFor(
          () =>
            state.current().recoveryEpoch === 1 &&
            state.current().authorityGeneration === 2,
          "auto-greet after restore",
          () => ({ state: state.current(), events }),
        );
        // The pre-restore attempt is stopped via grant-stale, not kept alive.
        await waitFor(
          () =>
            events.some(
              (e) =>
                e.event === "released" &&
                e.details?.workId === "issue:github.com:1001:10",
            ),
          "released #10",
          () => events,
        );
        const launchesBeforeNew = launchCalls;

        // End quarantine and dispatch issue #11.
        clock.freeze(restored.quarantineEndsAtMs + 1_000);
        await enrollment(host, REPO).administer(["dispatch", `${REPO}#11`]);
        await waitFor(
          () =>
            events.some(
              (e) =>
                e.event === "claimed" &&
                e.details?.workId === "issue:github.com:1001:11",
            ),
          "claimed #11",
          () => events,
        );
        expect(
          events.some(
            (e) =>
              e.event === "claim-refused" && e.details?.code === "grant-stale",
          ),
        ).toBe(false);
        // Pre-restore issue #10 was not claimed/launched a second time.
        expect(
          events.filter(
            (e) =>
              e.event === "claimed" &&
              e.details?.workId === "issue:github.com:1001:10",
          ).length,
        ).toBe(1);
        expect(launchesBeforeNew).toBeLessThanOrEqual(1);

        // Also verify a fenced incarnation cannot impersonate its successor
        // when re-greeting on a new epoch.
        const oldIncarnation = state.current().incarnation;
        const successor = hostLifecycle(state, digest, hostClock);
        const { incarnation: newIncarnation } = await successor.restart();
        expect(newIncarnation).not.toBe(oldIncarnation);
        let fencedError: unknown;
        try {
          await hostLifecycle(state, digest, hostClock).greet(oldIncarnation);
        } catch (error) {
          fencedError = error;
        }
        expect(isDisowned(fencedError)).toBe(true);
        expect(state.current().incarnation).toBe(newIncarnation);

        // End the dispatcher while the Hub still answers: a stopping Hub would
        // cut off its last lease release, which the dispatcher rightly reports.
        shutdown.abort();
        await loopPromise;
      }, start);
    } finally {
      shutdown.abort();
      await loopPromise;
      await apis[Symbol.asyncDispose]();
    }
  });
}, 90_000);

test("a dispatcher re-signs once on signature-expired and still fails within a bound when the clock stays wrong", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  await host.join();

  // First call signs with a clock 120s behind the Hub (outside ±30s skew + 60s window),
  // simulating a stalled request or mid-request clock jump; the retry reads current time.
  let staleReads = 0;
  const recoveringClock = {
    now: () => {
      staleReads += 1;
      return staleReads === 1
        ? scratch.clock.now() - 120_000
        : scratch.clock.now();
    },
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 50)),
  };
  const statusMessage = (seq: number) => ({
    kind: "host.status",
    v: 1,
    id: crypto.randomUUID(),
    payload: {
      hostSampleSeq: seq,
      sampledAtMs: scratch.clock.now(),
      totalSlots: 2,
      availableSlots: 2,
      activeAttempts: 0,
      degraded: false,
      accountWalls: [],
    },
  });
  const recoveringHub = hostHub(host.state, recoveringClock);
  const reply = await recoveringHub.client.signed(
    "/v1/status",
    statusMessage(1),
    recoveringHub.self(),
    isHostStatusReply,
  );
  expect(reply.kind).toBe("host.status.recorded");
  expect(staleReads).toBe(2);

  // When the host clock stays outside the Hub's strict timing window, re-signing
  // stops at the bound (1 retry = 2 signed attempts) and still fails with signature-expired.
  let skewedReads = 0;
  const skewedClock = {
    now: () => {
      skewedReads += 1;
      return scratch.clock.now() - 120_000;
    },
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 50)),
  };
  const skewedHub = hostHub(host.state, skewedClock);
  await expect(
    skewedHub.client.signed(
      "/v1/status",
      statusMessage(2),
      skewedHub.self(),
      isHostStatusReply,
    ),
  ).rejects.toMatchObject({ code: "signature-expired" });
  expect(skewedReads).toBe(2);
});

test("keepLease survives transient signature-expired renewals and stops once consecutive failures exceed the bound", async () => {
  const clock = {
    now: () => performance.now(),
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 50)),
  };
  const grant = (): Grant =>
    ({
      leaseId: "l",
      workId: "w",
      attempt: 1,
      endsAtMs: clock.now() + 300_000,
    }) as Grant;

  // Transient signature-expired followed by a valid renewal does not stop the attempt.
  let calls = 0;
  let stopped: string | undefined;
  const renewed = Promise.withResolvers<void>();
  const transientRenew = async (): Promise<Renewal> => {
    calls += 1;
    if (calls <= 2) {
      throw new HubRefusal(
        "signature-expired",
        "The signature timing window has passed",
      );
    }
    renewed.resolve();
    return {
      leaseId: "l",
      status: "renewed",
      endsAtMs: clock.now() + 300_000,
    };
  };
  {
    await using lease = keepLease(
      { renew: transientRenew },
      clock,
      grant(),
      (reason) => {
        stopped = reason;
      },
    );
    lease.renewNow();
    await waitFor(() => calls >= 1, "first expired renewal");
    lease.renewNow();
    await waitFor(() => calls >= 2, "second expired renewal");
    lease.renewNow();
    await renewed.promise;
    expect(stopped).toBeUndefined();
  }

  // Persistent signature-expired stops the attempt once the retry bound (3) is exceeded.
  let persistentCalls = 0;
  const persistentStopped = Promise.withResolvers<string>();
  const persistentRenew = async (): Promise<Renewal> => {
    persistentCalls += 1;
    throw new HubRefusal(
      "signature-expired",
      "The signature timing window has passed",
    );
  };
  {
    await using lease = keepLease(
      { renew: persistentRenew },
      clock,
      grant(),
      (reason) => persistentStopped.resolve(reason),
    );
    for (let i = 1; i <= 4; i++) {
      lease.renewNow();
      await waitFor(() => persistentCalls >= i, `expired renewal ${i}`);
    }
    expect(await persistentStopped.promise).toBe("lease-lost");
    expect(persistentCalls).toBe(4);
  }

  // An exhausted or aborted signature-expired refusal must propagate out of
  // untilSettled rather than being treated as a definitive refusal that clears the slot.
  const aborted = new AbortController();
  aborted.abort();
  const refusedCodes: string[] = [];
  await expect(
    untilSettled(
      () =>
        Promise.reject(
          new HubRefusal(
            "signature-expired",
            "The signature timing window has passed",
          ),
        ),
      aborted.signal,
      (code) => refusedCodes.push(code),
    ),
  ).rejects.toMatchObject({ code: "signature-expired" });
  expect(refusedCodes).toEqual([]);
});
