// Scope: end-to-end drill of GitHub token renewal alarms (#3937):
// 1. Stand-in GitHub revokes App access -> sidecar status records failure ->
//    Health reports it per owner (opt-in header, viewer-scoped) -> Web Push
//    sends ONE lock-screen-safe alarm notice (>= 20m before expiry) ->
//    repeated failures send no duplicate -> access restored and renewed
//    without restarting the Hub -> Health clears and Web Push sends ONE
//    all-clear notice -> further healthy runs send no duplicate.
// 2. Dead timer (no failed run) -> raises Health + ONE Web Push alarm at least
//    20 minutes before expiry -> expiry sends no duplicate -> recovery without
//    Hub restart clears Health and sends ONE all-clear notice.
import { strict as assert } from "node:assert";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry } from "../../packages/hub/src/core/breaker-registry.ts";
import { configuredSource } from "../../packages/hub/src/intake/index.ts";
import { sourceHealth } from "../../packages/hub/src/program/source-health.ts";
import type { SourcesConfig } from "../../packages/hub/src/program/sources-config.ts";
import { inspectTokenRenewals } from "../../packages/hub/src/program/token-renewal-health.ts";
import type { RawPushSender } from "../../packages/hub/src/push/transport.ts";
import type { PushNotificationPayload } from "../../packages/protocol/src/web-push.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPackage } from "./build-package.ts";
import { enrollmentScratch, FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  asBob,
  BOB,
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  MINUTE,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";
import {
  type TokenIssuer,
  tokenIssuer,
  tokenRenewer,
} from "./token-issuer-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const CAROL = "front:carol@example.com";
const asCarol = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "Carol@Example.com",
};

let builtDir = "";
let server: ReturnType<typeof Bun.serve>;
let activeIssuer: TokenIssuer | undefined;

beforeAll(async () => {
  builtDir = mkdtempSync(join(tmpdir(), "jig-token-alarm-build-"));
  await prepareProtocol();
  await buildPackage(ROOT, "packages/hub", join(builtDir, "hub"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      (await activeIssuer?.answer(request)) ??
      new Response("", { status: 404 }),
  });
}, 60_000);

afterAll(async () => {
  await server?.stop(true);
  rmSync(builtDir, { recursive: true, force: true });
});

async function subscribeDevice(
  hub: Awaited<ReturnType<typeof openWork>>,
  headers: Record<string, string>,
  endpoint: string,
  device: ReturnType<typeof makeDevice>,
) {
  const authed = await browser(hub, headers);
  const reply = await ask(
    hub,
    "feed",
    "/feed/push/subscribe",
    authed,
    frame("push.subscribe", {
      endpoint,
      keys: device.keys,
      eventKinds: ["need-parked", "pr-ready", "token-renewal"],
    }),
  );
  expect(reply.status).toBe(200);
}

function makeSources(
  widgetTokenFile: string,
  secretTokenFile: string,
): SourcesConfig {
  return {
    registries: [],
    checkpointKeys: [],
    github: {
      webhookSecretFiles: [],
      callsPerHour: 1000,
      owners: [
        { ownerId: "10", tokenFile: widgetTokenFile },
        { ownerId: "20", tokenFile: secretTokenFile },
      ],
      repositories: [
        {
          owner: "sample",
          ownerId: "10",
          name: "widgets",
          repositoryId: WIDGETS.repositoryId,
        },
        {
          owner: "sample",
          ownerId: "20",
          name: "secrets",
          repositoryId: SECRETS.repositoryId,
        },
      ],
    },
  };
}

async function setupDrill() {
  const scratch = enrollmentScratch();
  // Align scratch clock with real wall clock so renew-tokens' 1h tokens line up.
  const delta = Temporal.Now.instant().epochMilliseconds - scratch.clock.now();
  scratch.advance(delta);

  const issuer = tokenIssuer();
  activeIssuer = issuer;

  const tokensDir = join(scratch.directory, "tokens");
  const owner10Dir = join(tokensDir, "owner-10");
  const owner20Dir = join(tokensDir, "owner-20");
  mkdirSync(owner10Dir, { recursive: true, mode: 0o700 });
  mkdirSync(owner20Dir, { recursive: true, mode: 0o700 });
  const widgetTokenFile = join(owner10Dir, "token");
  const secretTokenFile = join(owner20Dir, "token");

  const renewer = tokenRenewer(builtDir, issuer, server.url.href, {
    installations: [
      {
        installationId: "4711",
        tokens: [
          {
            file: widgetTokenFile,
            repositories: ["widgets"],
            permissions: { contents: "read", issues: "read" },
          },
        ],
      },
      {
        installationId: "4712",
        tokens: [
          {
            file: secretTokenFile,
            repositories: ["secrets"],
            permissions: { contents: "read", issues: "read" },
          },
        ],
      },
    ],
  });

  // Initial healthy renewal before Hub checks.
  expectSpawnExit(await renewer.renew(), 0);

  const sourcesConfig = makeSources(widgetTokenFile, secretTokenFile);
  const devices = {
    alice: {
      endpoint: "https://fcm.googleapis.com/fcm/send/alice-token-alarm",
      device: makeDevice(),
    },
    bob: {
      endpoint: "https://fcm.googleapis.com/fcm/send/bob-token-alarm",
      device: makeDevice(),
    },
    carol: {
      endpoint: "https://fcm.googleapis.com/fcm/send/carol-token-alarm",
      device: makeDevice(),
    },
  };
  const received: {
    alice: PushNotificationPayload[];
    bob: PushNotificationPayload[];
    carol: PushNotificationPayload[];
  } = { alice: [], bob: [], carol: [] };

  let failPush = false;
  const sendRaw: RawPushSender = async (input) => {
    if (failPush) return { status: 429, retryAfterHeader: "5" };
    for (const [who, entry] of Object.entries(devices) as [
      keyof typeof devices,
      (typeof devices)["alice"],
    ][]) {
      if (input.pinned.url.href === entry.endpoint) {
        received[who].push(decryptPush(input.body, entry.device));
      }
    }
    return { status: 201, retryAfterHeader: null };
  };

  const registry = createRegistry([]);
  assert(registry.ok);
  const configured = [
    configuredSource({
      kind: "repository",
      forgeId: FORGE,
      ownerId: "10",
      repoId: WIDGETS.repositoryId,
    }),
    configuredSource({
      kind: "repository",
      forgeId: FORGE,
      ownerId: "20",
      repoId: SECRETS.repositoryId,
    }),
  ];

  const hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      sendRaw,
      coalesceMs: 5,
    },
    sources: sourcesConfig,
    sourceHealth: (storage) =>
      sourceHealth({
        config: sourcesConfig,
        registry: registry.value,
        storage: {
          breakerRecord: storage.breakerRecord,
          gappedSources: storage.gappedSources,
          everScanned: () => true,
        },
        perOwner: ["github-reads"],
        linear: "linear-reads",
        sources: configured,
        short: () => [],
        nowMs: scratch.clock.now,
      }),
  });

  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read", "health.read"],
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: BOB,
    repositories: [SECRETS.repoId],
    capabilities: ["work.read", "health.read"],
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: CAROL,
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read"],
  });

  await subscribeDevice(
    hub,
    asAlice,
    devices.alice.endpoint,
    devices.alice.device,
  );
  await subscribeDevice(hub, asBob, devices.bob.endpoint, devices.bob.device);
  await subscribeDevice(
    hub,
    asCarol,
    devices.carol.endpoint,
    devices.carol.device,
  );

  async function health(
    headers: Record<string, string>,
    withOptIn = true,
  ): Promise<Record<string, unknown>> {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      withOptIn ? { ...headers, "x-jig-token-renewals": "1" } : headers,
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { health: Record<string, unknown> })
      .health;
  }

  return {
    scratch,
    hub,
    issuer,
    renewer,
    received,
    health,
    widgetTokenFile,
    setFailPush: (next: boolean) => {
      failPush = next;
    },
  };
}

test("drill: stand-in GitHub revokes access -> Health + one Web Push alarm -> recovery without restart -> all-clear once", async () => {
  const { scratch, hub, issuer, renewer, received, health } =
    await setupDrill();
  using _scratch = scratch;
  await using _hub = hub;

  // Healthy initial state: visible per owner with opt-in, hidden without opt-in.
  expect(await health(asAlice, false)).not.toHaveProperty("tokenRenewals");
  const initialAlice = await health(asAlice);
  expect(initialAlice.tokenRenewals).toHaveLength(1);
  expect(initialAlice.tokenRenewals).toMatchObject([
    { ownerId: "10", owner: "sample", state: "ok", reason: null },
  ]);
  const initialBob = await health(asBob);
  expect(initialBob.tokenRenewals).toMatchObject([
    { ownerId: "20", owner: "sample", state: "ok", reason: null },
  ]);
  await pushOf(hub).flush();
  expect(received.alice).toEqual([]);
  expect(received.bob).toEqual([]);
  expect(received.carol).toEqual([]);

  // One run that fails with most of the hour left shows on Health, but sends
  // nothing, and neither does the next good run: a flapping network is quiet.
  issuer.refuses = 500;
  issuer.refusing = "4711";
  for (let flap = 0; flap < 2; flap += 1) {
    issuer.refuses = 500;
    expectSpawnExit(await renewer.renew(), 1);
    expect((await health(asAlice)).tokenRenewals).toMatchObject([
      { ownerId: "10", state: "failed", reason: "GitHub answered 500" },
    ]);
    await pushOf(hub).flush();
    issuer.refuses = undefined;
    expectSpawnExit(await renewer.renew(), 0);
    await pushOf(hub).flush();
  }
  expect(received.alice).toEqual([]);

  // Stand-in GitHub takes away access for owner 10 only, for several runs.
  scratch.advance(27 * MINUTE);
  issuer.refuses = 403;
  issuer.refusing = "4711";
  expectSpawnExit(await renewer.renew(), 1);

  const failedAlice = (await health(asAlice)).tokenRenewals as Array<
    Record<string, unknown>
  >;
  expect(failedAlice).toHaveLength(1);
  expect(failedAlice[0]).toMatchObject({
    ownerId: "10",
    owner: "sample",
    state: "failed",
    reason: "GitHub answered 403",
  });
  // Alarm raised well over 20 minutes before the current token ends.
  expect(
    Number(failedAlice[0]?.endsAtMs) - scratch.clock.now(),
  ).toBeGreaterThan(20 * MINUTE);
  // Owner 20 is unaffected.
  expect((await health(asBob)).tokenRenewals).toMatchObject([
    { ownerId: "20", state: "ok", reason: null },
  ]);

  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(1);
  expect(received.alice[0]).toMatchObject({
    v: 1,
    kind: "token-renewal",
    alert: "alarm",
    path: "/#health",
  });
  // Lock-screen safe: no owner name, repo name, secret, or raw error in payload.
  const alarmText = JSON.stringify(received.alice[0]);
  expect(alarmText).not.toMatch(/sample|widgets|ghs_|403|token\.status/i);
  expect(received.bob).toEqual([]);
  expect(received.carol).toEqual([]);

  // A second failed run while still revoked must NOT send a duplicate alarm.
  expectSpawnExit(await renewer.renew(), 1);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(1);

  // Restore access and renew WITHOUT restarting the Hub.
  issuer.refuses = undefined;
  issuer.refusing = undefined;
  expectSpawnExit(await renewer.renew(), 0);

  expect((await health(asAlice)).tokenRenewals).toMatchObject([
    { ownerId: "10", owner: "sample", state: "ok", reason: null },
  ]);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(2);
  expect(received.alice[1]).toMatchObject({
    v: 1,
    kind: "token-renewal",
    alert: "clear",
    path: "/#health",
  });
  expect(received.bob).toEqual([]);
  expect(received.carol).toEqual([]);

  // Another healthy renewal must NOT send a second all-clear.
  expectSpawnExit(await renewer.renew(), 0);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(2);
}, 30_000);

test("drill: dead timer raises Health + one Web Push alarm >= 20m before expiry, then recovers with all-clear once", async () => {
  const { scratch, hub, issuer, renewer, received, health } =
    await setupDrill();
  using _scratch = scratch;
  await using _hub = hub;

  await pushOf(hub).flush();
  expect(received.alice).toEqual([]);

  // 30 minutes left: still healthy, no alarm.
  scratch.advance(30 * MINUTE);
  expect((await health(asAlice)).tokenRenewals).toMatchObject([
    { ownerId: "10", state: "ok", reason: null },
  ]);
  await pushOf(hub).flush();
  expect(received.alice).toEqual([]);

  // 24 minutes left (<= 25m lead, >= 20m before expiry): dead timer raises alarm!
  scratch.advance(6 * MINUTE);
  const staleAlice = (await health(asAlice)).tokenRenewals as Array<
    Record<string, unknown>
  >;
  expect(staleAlice).toMatchObject([
    {
      ownerId: "10",
      owner: "sample",
      state: "stale",
      reason: "Renewal timer has not run",
    },
  ]);
  expect(Number(staleAlice[0]?.endsAtMs) - scratch.clock.now()).toBeGreaterThan(
    20 * MINUTE,
  );
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(1);
  expect(received.alice[0]).toMatchObject({
    kind: "token-renewal",
    alert: "alarm",
    path: "/#health",
  });
  expect(received.bob).toHaveLength(1);
  expect(received.carol).toEqual([]);

  // Token expires: state moves to expired, still NO duplicate alarm push.
  scratch.advance(25 * MINUTE);
  expect((await health(asAlice)).tokenRenewals).toMatchObject([
    { ownerId: "10", state: "expired" },
  ]);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(1);

  // Timer resumes without restarting the Hub (issue token ending 60m past simulated clock).
  issuer.lifeMs = 121 * MINUTE;
  expectSpawnExit(await renewer.renew(), 0);
  expect((await health(asAlice)).tokenRenewals).toMatchObject([
    { ownerId: "10", state: "ok", reason: null },
  ]);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(2);
  expect(received.alice[1]).toMatchObject({
    kind: "token-renewal",
    alert: "clear",
    path: "/#health",
  });
}, 30_000);

test("edge cases: static PAT omitted, superseded failure cleared, separate registry token and missing/corrupt files alarmed", () => {
  using scratch = enrollmentScratch();
  const now = scratch.clock.now();
  const dir = join(scratch.directory, "edge");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = join(dir, "hub");
  const registryFile = join(dir, "registry");
  const cfg: SourcesConfig = {
    registries: [],
    checkpointKeys: [],
    registryTokenFile: registryFile,
    github: {
      webhookSecretFiles: [],
      callsPerHour: 1000,
      owners: [{ ownerId: "10", tokenFile }],
      repositories: [
        {
          owner: "sample",
          ownerId: "10",
          name: "widgets",
          repositoryId: WIDGETS.repositoryId,
        },
      ],
    },
  };

  // Static personal tokens with no expiry and no status file produce no entry.
  writeFileSync(tokenFile, "ghp_static1\n", { mode: 0o600 });
  writeFileSync(registryFile, "ghp_static2\n", { mode: 0o600 });
  expect(inspectTokenRenewals(cfg, now)).toEqual([]);

  // Expiring token whose failed status file was superseded by a newer token clears cleanly.
  const olderEnd = Temporal.Instant.fromEpochMilliseconds(now + 40 * MINUTE);
  const newerEnd = Temporal.Instant.fromEpochMilliseconds(now + 55 * MINUTE);
  writeFileSync(tokenFile, `ghs_newer\n${newerEnd.toString()}\n`, {
    mode: 0o600,
  });
  writeFileSync(
    `${tokenFile}.status.json`,
    JSON.stringify({
      ok: false,
      checkedAt: Temporal.Instant.fromEpochMilliseconds(
        now - MINUTE,
      ).toString(),
      endsAt: olderEnd.toString(),
      reason: "GitHub answered 500",
    }),
    { mode: 0o600 },
  );
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    { ownerId: "10", state: "ok", alarmed: false, reason: null },
  ]);

  // Separate registryTokenFile going stale raises the owner's alarm even if hub token is ok.
  const soonEnd = Temporal.Instant.fromEpochMilliseconds(now + 20 * MINUTE);
  writeFileSync(registryFile, `ghs_reg\n${soonEnd.toString()}\n`, {
    mode: 0o600,
  });
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    {
      ownerId: "10",
      state: "stale",
      alarmed: true,
      endsAtMs: soonEnd.epochMilliseconds,
      reason: "Renewal timer has not run",
    },
  ]);

  // A fresh failure of the other file, too early to alarm, hides no alarm.
  writeFileSync(
    `${tokenFile}.status.json`,
    JSON.stringify({
      ok: false,
      checkedAt: Temporal.Instant.fromEpochMilliseconds(now).toString(),
      endsAt: newerEnd.toString(),
      reason: "GitHub answered 500",
    }),
    { mode: 0o600 },
  );
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    { ownerId: "10", state: "failed", alarmed: true },
  ]);

  // Corrupt status file raises failed state.
  writeFileSync(`${registryFile}.status.json`, "{bad json", { mode: 0o600 });
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    {
      ownerId: "10",
      state: "failed",
      alarmed: true,
      reason: "Token renewal status is unreadable",
    },
  ]);

  // Missing token file keeps failed status reason when one exists, else reports missing.
  rmSync(tokenFile);
  rmSync(`${registryFile}.status.json`);
  writeFileSync(registryFile, `ghs_reg2\n${newerEnd.toString()}\n`, {
    mode: 0o600,
  });
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    {
      ownerId: "10",
      state: "failed",
      alarmed: true,
      reason: "GitHub answered 500",
    },
  ]);
  rmSync(`${tokenFile}.status.json`);
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    {
      ownerId: "10",
      state: "failed",
      alarmed: true,
      reason: "Token file is missing or unreadable",
    },
  ]);

  // Non-ENOENT filesystem error on the sidecar (e.g. EISDIR) is flagged unreadable, not absent.
  writeFileSync(tokenFile, `ghs_ok\n${newerEnd.toString()}\n`, {
    mode: 0o600,
  });
  mkdirSync(`${tokenFile}.status.json`);
  expect(inspectTokenRenewals(cfg, now)).toMatchObject([
    {
      ownerId: "10",
      state: "failed",
      alarmed: true,
      reason: "Token renewal status is unreadable",
    },
  ]);
});

test("regressions: static PAT recovery, stale alarm drop after outage, and separate work/token batches", async () => {
  const {
    scratch,
    hub,
    issuer,
    renewer,
    received,
    widgetTokenFile,
    setFailPush,
  } = await setupDrill();
  using _scratch = scratch;
  await using _hub = hub;

  await pushOf(hub).flush();
  expect(received.alice).toEqual([]);

  scratch.advance(27 * MINUTE);
  // 1. Token alarm + work event ready in the same flush must NOT collapse into one mixed notice.
  issuer.refuses = 403;
  issuer.refusing = "4711";
  expectSpawnExit(await renewer.renew(), 1);
  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 71,
    headSha: "c".repeat(40),
  });
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(2);
  expect(received.alice.map(({ kind, path }) => [kind, path])).toEqual([
    ["token-renewal", "/#health"],
    ["pr-ready", "/#merge/pull%3Agithub.com%3A1001%3A71"],
  ]);

  // 2. Reverting to a static PAT and removing the sidecar closes the active incident and sends one all-clear.
  writeFileSync(widgetTokenFile, "ghp_fallbackpat\n", { mode: 0o600 });
  rmSync(`${widgetTokenFile}.status.json`);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(3);
  expect(received.alice[2]).toMatchObject({
    kind: "token-renewal",
    alert: "clear",
    path: "/#health",
  });

  // 3. If push service fails during an alarm and the renewal recovers before retry, stale alarm is dropped.
  issuer.refuses = 403;
  issuer.refusing = "4711";
  expectSpawnExit(await renewer.renew(), 1);
  setFailPush(true);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(3);

  issuer.refuses = undefined;
  issuer.refusing = undefined;
  expectSpawnExit(await renewer.renew(), 0);
  setFailPush(false);
  scratch.advance(6_000);
  await pushOf(hub).flush();
  expect(received.alice).toHaveLength(4);
  expect(received.alice[3]).toMatchObject({
    kind: "token-renewal",
    alert: "clear",
    path: "/#health",
  });

  // 4. A status that cannot be written leaves the renewal itself done and
  // reported as done. The run still fails, so that systemd names it.
  rmSync(`${widgetTokenFile}.status.json`);
  mkdirSync(`${widgetTokenFile}.status.json`);
  const before = readFileSync(widgetTokenFile, "utf8");
  const ran = await renewer.renew();
  expectSpawnExit(ran, 1);
  expect(readFileSync(widgetTokenFile, "utf8")).not.toBe(before);
  expect(ran.stdout.match(/"github-token-renewed"/g)).toHaveLength(2);
  expect(ran.stderr).toContain("github-token-status-not-written");
  expect(ran.stderr).not.toContain("github-token-renewal-failed");
}, 30_000);
