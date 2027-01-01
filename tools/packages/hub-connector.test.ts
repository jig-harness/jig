// Scope: what an enrolled private connector can and cannot do on a running Hub:
// reports and inventories under its live grant, replies that repeat, and a
// credential that reaches nothing else.
import { generateKeyPairSync, sign } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { describe, expect, spyOn, test } from "bun:test";
import { createHubTransport } from "../../packages/integration/src/hub-transport.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { IntakeTransport } from "../../packages/integration/src/intake.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import {
  databaseAt,
  observation,
  onPostgres,
} from "../design/hub-storage-fixture.ts";
import {
  type Connector,
  enrollConnector,
  issue,
  knowIssues,
  openRows,
  refusal,
  reportingScope,
  TRACKER,
  trackerBinding,
} from "./hub-connector-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";

const report = (connector: Connector, ids: string[], id?: string) =>
  connector.call(
    "tracker.observed",
    { observations: ids.map((itemId) => issue(itemId)) },
    id,
  );

async function until(condition: () => boolean, waitMs = 15_000) {
  const deadline = performance.now() + waitMs;
  while (!condition() && performance.now() < deadline) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

describe("a report", () => {
  test("gets its original reply again, also from the Hub's next process", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    const batch = { idempotencyKey: "first", observations: [issue("a")] };
    const send = (payload: object, id = "first") =>
      connector.call("tracker.observed", payload, id);
    const original = await send(batch);
    expect(original).toMatchObject({
      kind: "intake.accepted",
      replyTo: "first",
      payload: { acceptedCount: 1, ignoredStaleCount: 0 },
    });
    scratch.advance(5_000);
    expect(await send(batch)).toEqual(original);
    await hub.restart();
    await connector.machine.restart();
    expect(await send(batch)).toEqual(original);
    expect(rows.observed()).toEqual([["a", 1]]);

    // A batch that changed nothing is answered from memory as well.
    const stale = { idempotencyKey: "stale", observations: [issue("a")] };
    const ignored = await send(stale, "stale");
    expect(ignored).toMatchObject({
      payload: { acceptedCount: 0, ignoredStaleCount: 1 },
    });
    scratch.advance(5_000);
    expect(await send(stale, "stale")).toEqual(ignored);
  });

  test("cannot reuse a key for other content or another message", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    expect(await report(connector, ["a"], "key")).toMatchObject({
      kind: "intake.accepted",
    });
    expect(await report(connector, ["b"], "key")).toEqual(
      refusal("key-reused"),
    );
    expect(
      await connector.call(
        "tracker.observed",
        { idempotencyKey: "key", observations: [issue("a")] },
        "another-message",
      ),
    ).toEqual(refusal("key-reused"));
    expect(rows.observed()).toEqual([["a", 1]]);
  });

  test("is refused at commit when the grant was narrowed after it was admitted", async () => {
    using scratch = enrollmentScratch();
    let hold: (partition: string) => Promise<unknown> = () => Promise.resolve();
    const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
      ...log,
      async append(entry) {
        await hold(entry.partition);
        return await log.append(entry);
      },
    });
    await using hub = await openHub(scratch, "hub", { wrapLog });
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    await report(connector, ["a"]);

    const written = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    hold = async (partition) => {
      if (partition !== TRACKER) return await Bun.sleep(100);
      writing.resolve();
      await written.promise;
    };
    const admitted = report(connector, ["b"]);
    await writing.promise;
    // This one is authenticated after the write ahead of it, under the grant
    // that still holds, and decides after the change. Its nonce is asked for
    // before the change is, so it reads the grant first, however slow the disk.
    using nonces = spyOn(hub.hub, "recordNonce");
    const overtaken = report(connector, ["c"]);
    await until(() => nonces.mock.calls.length > 0);
    const narrowed = hub.admin.changeGrant({
      hostId: connector.hostId,
      scope: reportingScope([{ ...trackerBinding, scope: "another-team" }]),
      ownerEligible: false,
      actor: "operator",
    });
    written.resolve();
    expect(await admitted).toMatchObject({ kind: "intake.accepted" });
    expect(await overtaken).toEqual(refusal("grant-stale"));
    await narrowed;
    expect(await report(connector, ["d"])).toEqual(refusal("outside-scope"));
    expect(rows.observed()).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
  });

  test("after its source began counting again never lowers the evidence revision", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    const at = async (sourceRevision: number, state = "open") =>
      (
        await connector.call("tracker.observed", {
          observations: [issue("a", sourceRevision, state)],
        })
      ).payload;
    const assigned = (evidenceRevision: number) => ({
      acceptedCount: 1,
      assignedEvidenceRevisions: [{ subjectId: "a", evidenceRevision }],
    });
    expect(await at(8)).toMatchObject(assigned(1));
    expect(await at(9)).toMatchObject(assigned(2));
    expect(await at(1, "closed")).toMatchObject({
      acceptedCount: 0,
      ignoredStaleCount: 1,
    });
    expect(await at(10)).toMatchObject(assigned(3));
    expect(rows.observed()).toEqual([
      ["a", 8],
      ["a", 9],
      ["a", 10],
    ]);
  });

  test("reaches the work partition", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    await report(connector, ["a", "b"]);
    const left = () => hub.hub.nextSourceInvalidation(TRACKER);
    await until(() => left() === undefined);

    // The next start finishes one that was left, whoever may report by then.
    await hub.admin.revokeHost({ hostId: connector.hostId, actor: "operator" });
    await hub.hub.recordSourceObservation({
      kind: "tracker",
      trust: "connector",
      coverage: "complete",
      observation: issue("c"),
    });
    expect(left()).toBeDefined();
    await hub.restart();
    await until(() => left() === undefined);
  });
});

test("the periodic sweep carries a notice that arrived after startup", async () => {
  using scratch = enrollmentScratch();
  const clock = createScriptedClock();
  await using hub = await openHub(scratch, "hub", {
    connectors: { clock: { ...clock, wallMs: scratch.clock.now } },
  });
  await until(() => clock.pendingSleeps() > 0, 2_000);
  await hub.hub.addPartition(TRACKER);
  await hub.hub.recordSourceObservation({
    kind: "tracker",
    trust: "connector",
    coverage: "complete",
    observation: issue("periodic-late"),
  });
  const pending = () => hub.hub.nextSourceInvalidation(TRACKER);
  expect(pending()).toBeDefined();
  scratch.advance(30_000);
  await clock.advance(30_000);
  await until(() => pending() === undefined, 2_000);
}, 8_000);

test.skipIf(onPostgres)(
  "the default SQLite sweep parks and a direct write waits for restart replay",
  async () => {
    using scratch = enrollmentScratch();
    using timers = spyOn(globalThis, "setTimeout");
    const appending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let replaying = false;
    await using hub = await openHub(scratch, "hub", {
      wrapLog: (log) => ({
        ...log,
        async append(entry) {
          if (replaying && entry.partition === "work") {
            appending.resolve();
            await release.promise;
          }
          return log.append(entry);
        },
      }),
    });

    await hub.waitForFirstConnectorSweep();
    await hub.hub.addPartition(TRACKER);
    await hub.hub.recordSourceObservation({
      kind: "tracker",
      trust: "connector",
      coverage: "complete",
      observation: issue("on-restart"),
    });
    const pending = () => hub.hub.nextSourceInvalidation(TRACKER);
    expect(pending()).toBeDefined();
    // An ordinary connector sleep arms the 30-second periodic timer.
    expect(timers.mock.calls.some(([, delay]) => delay === 30_000)).toBe(false);

    using writer = databaseAt(hub.config.databasePath);
    writer.run("PRAGMA busy_timeout=0");
    replaying = true;
    let write: Promise<void>;
    try {
      await hub.restart();
      await appending.promise;
      write = hub.waitForFirstConnectorSweep().then(() => {
        writer.run("CREATE TABLE fixture_write (id INTEGER PRIMARY KEY)");
      });
      // Give an already-settled wait its turn while the append owns the lock.
      await Promise.race([write, setImmediate()]);
    } finally {
      release.resolve();
    }
    await write;
    expect(pending()).toBeUndefined();
  },
);

test.each([0, 360_000])("allows intake after %i ms", async (elapsed) => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", {
    connectors: {
      config: {
        repositories: [
          {
            sourceInstanceId: "forge",
            repositoryId: "repository",
            name: "owner/repository",
            formerNames: [],
          },
        ],
        snapshotKeys: [],
      },
    },
  });
  const connector = await enrollConnector(
    scratch,
    hub,
    "connector",
    reportingScope([
      trackerBinding,
      {
        sourceInstanceId: "forge",
        scope: "owner/repository",
        factFamilies: ["forge", "ci"],
        ciProviders: ["github-actions"],
      },
    ]),
  );
  const holder = openHost(scratch, hub, "holder");
  const held = await holder.join();
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const launch = await reserveLaunch(
    hub.hub,
    {
      hostId: held.hostId,
      boot: held.incarnation,
      grantRevision: held.grantRevision,
    },
    scratch.clock.now(),
    "restored-intake-hold",
  );
  expect(await hub.hub.consumeEffect(launch)).toMatchObject({ ok: true });
  await hub.restart(0, "restore");
  const deadline = scratch.clock.now() + 360_000;
  scratch.advance(elapsed);
  const quarantine = {
    active: true,
    endsAtMs: elapsed < 360_000 ? deadline : null,
  };
  expect(hub.hub.quarantine()).toEqual(quarantine);
  const claim = signedBy(
    held,
    hub.pin,
    scratch.clock,
    "/v1/work/claim",
    {
      kind: "work.claim",
      v: 1,
      id: "claim-hold",
      payload: {
        idempotencyKey: "claim-hold",
        offerId: "a".repeat(32),
        workId: "test-work",
        expectedEvidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: held.grantRevision,
      },
    },
    { "x-jig-recovery-epoch": String(hub.hub.fence.recoveryEpoch) },
  );
  expect(await claim()).toMatchObject({
    status: 503,
    kind: "error",
    payload: { code: "quarantine-active" },
  });
  expect(await report(connector, ["a"])).toMatchObject({
    kind: "intake.accepted",
    payload: { acceptedCount: 1 },
  });
  const forge = {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    prNumber: 7,
    sourceRevision: 1,
    observedAtMs: scratch.clock.now(),
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeableState: "unknown",
    unresolvedThreadCount: 0,
  };
  expect(
    await connector.call("forge.observed", { observations: [forge] }),
  ).toMatchObject({ kind: "intake.accepted", payload: { acceptedCount: 1 } });
  expect(
    await connector.call("ci.observed", {
      observations: [
        {
          sourceInstanceId: "forge",
          repo: "owner/repository",
          provider: "github-actions",
          runId: "run",
          runAttempt: 1,
          headSha: forge.headSha,
          checkName: "verify",
          status: "running",
          sourceRevision: 1,
          observedAtMs: scratch.clock.now(),
        },
      ],
    }),
  ).toMatchObject({ kind: "intake.accepted", payload: { acceptedCount: 1 } });
  const scan = await connector.scan("scan");
  expect(
    await connector.call(
      "intake.inventory.submit",
      {
        scanBoundaryId: scan.scanBoundaryId,
        grantRevision: scan.grantRevision,
        pageSeq: 1,
        presentIds: [],
        complete: true,
        totalPages: 1,
        consistencyMode: "individually-confirmed",
        snapshotToken: "snapshot",
      },
      "submit",
    ),
  ).toMatchObject({ kind: "intake.accepted" });
  expect(hub.hub.quarantine()).toEqual(quarantine);
});

describe("the transport", () => {
  const wire = { path: "/v1/intake/tracker", method: "POST", body: "{}" };

  test("sends nothing with the enrollment of another Hub or host", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const { enrollmentFile, hostId } = await enrollConnector(scratch, hub);
    using sent = spyOn(globalThis, "fetch");
    for (const target of [
      { hubInstanceId: "other", credentialId: hostId },
      { hubInstanceId: "hub", credentialId: "other" },
    ])
      await expect(
        createHubTransport({ enrollmentFile, target })(
          wire as Parameters<IntakeTransport>[0],
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "not-enrolled" });
    expect(sent).not.toHaveBeenCalled();
  });

  test("ends with its caller, also while it asks for a new recovery epoch", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const { enrollmentFile, hostId } = await enrollConnector(scratch, hub);
    await hub.restart(0, "restore");
    const send = createHubTransport({
      enrollmentFile,
      target: { hubInstanceId: "hub", credentialId: hostId },
      now: scratch.clock.now,
    });
    const stop = new AbortController();
    const real = globalThis.fetch;
    const asked: string[] = [];
    using _fetch = spyOn(globalThis, "fetch").mockImplementation(((
      url: string,
      init: RequestInit,
    ) => {
      const { pathname } = new URL(url);
      asked.push(pathname);
      if (pathname === "/v1/epoch") stop.abort();
      return real(url, init);
    }) as typeof fetch);
    await expect(
      send(wire as Parameters<IntakeTransport>[0], stop.signal),
    ).rejects.toMatchObject({ code: "hub-unreachable" });
    expect(asked).toEqual([wire.path, "/v1/epoch"]);
  });
});

test("an integration credential reaches no work, effect or source write", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const connector = await enrollConnector(scratch, hub);
  const reserve = (effectKind: string, target: object) =>
    connector.call("effect.reserve", { effectKind, target });
  const refused = refusal("outside-scope");
  expect(await reserve("launch", { workflow: "pickup" })).toEqual(refused);
  expect(await reserve("forge.write", { action: "comment" })).toEqual(refused);
  expect(await reserve("tracker.write", { action: "assign" })).toEqual(refused);
  const others = Object.values(host.routes).filter(
    ({ name, endpoints }) =>
      (name === "work.claim" || name.startsWith("effect.")) &&
      endpoints[0]?.listener === "host" &&
      endpoints[0].direction === "client-to-hub",
  );
  expect(others.length).toBeGreaterThan(3);
  for (const { name } of others)
    expect(await connector.call(name, {}), name).toEqual(refused);
});

test("a connector's reports and inventories share one quota", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const connector = await enrollConnector(scratch, hub);
  using rows = openRows(hub);
  const { sourceInstanceId, scope } = trackerBinding;
  const scan = (id: string) =>
    connector.call(
      "intake.inventory.start",
      { sourceInstanceId, scope, factFamily: "tracker" },
      id,
    );
  // A repeated request counts as well.
  for (let sent = 0; sent < 60; sent++) {
    await report(connector, ["a"], "report");
    await scan("scan");
  }
  const refused = refusal("rate-limited");
  expect(await report(connector, ["b"])).toEqual(refused);
  expect(await scan("later")).toEqual(refused);
  expect(rows.observed()).toEqual([["a", 1]]);
  scratch.advance(60_000);
  await report(connector, ["b"]);
  expect(rows.observed()).toEqual([
    ["a", 1],
    ["b", 1],
  ]);
});

test("one source has one connector", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const first = await enrollConnector(scratch, hub, "first");
  await expect(enrollConnector(scratch, hub, "second")).rejects.toEqual(
    expect.objectContaining({
      failure: expect.objectContaining({ code: "host-conflict" }),
    }),
  );
  scratch.advance(700_000);
  const elsewhere = reportingScope([{ ...trackerBinding, scope: "support" }]);
  const second = await enrollConnector(scratch, hub, "third", elsewhere);
  await expect(
    hub.admin.changeGrant({
      hostId: second.hostId,
      scope: reportingScope(),
      ownerEligible: false,
      actor: "operator",
    }),
  ).rejects.toEqual(
    expect.objectContaining({
      failure: expect.objectContaining({ code: "host-conflict" }),
    }),
  );
  // Its own grant may change, and a revoked connector leaves its source free.
  await hub.admin.changeGrant({
    hostId: first.hostId,
    scope: reportingScope([
      { ...trackerBinding, trackerFactFamilies: ["issue-state", "labels"] },
    ]),
    ownerEligible: false,
    actor: "operator",
  });
  await hub.admin.revokeHost({ hostId: first.hostId, actor: "operator" });
  await enrollConnector(scratch, hub, "fourth");
});

describe("an inventory", () => {
  const page = (
    scan: { scanBoundaryId: string; grantRevision: number },
    pageSeq: number,
    presentIds: string[],
    last = false,
  ) => ({
    scanBoundaryId: scan.scanBoundaryId,
    grantRevision: scan.grantRevision,
    pageSeq,
    presentIds,
    complete: last,
    ...(last ? { totalPages: pageSeq } : {}),
    consistencyMode: "individually-confirmed",
    snapshotToken: "snapshot",
  });
  const submit = (connector: Connector, payload: object, id?: string) =>
    connector.call("intake.inventory.submit", payload, id);
  const provider = generateKeyPairSync("ed25519");
  const pinned = {
    repositories: [],
    snapshotKeys: [
      {
        providerId: "provider",
        sourceInstanceId: "tracker",
        publicKey: provider.publicKey,
      },
    ],
  };
  /** What the provider states about the whole scope in these pages. */
  const statement = (
    scan: Awaited<ReturnType<Connector["scan"]>>,
    pages: string[][],
    generatedAtMs: number,
  ) => {
    const { scanBoundaryId, baselineEvidenceRevision } = scan;
    const digest = (text: string) =>
      digestBytes(new TextEncoder().encode(text));
    const digests = pages.map((presentIds, index) =>
      digest(canonicalJson({ scanBoundaryId, pageSeq: index + 1, presentIds })),
    );
    return {
      providerId: "provider",
      sourceInstanceId: "tracker",
      scope: "team",
      scanBoundaryId,
      baselineEvidenceRevision,
      pageChainDigest: digest(digests.join("")),
      totalPages: pages.length,
      completenessScope: "full-scope-complete",
      generatedAtMs,
    };
  };
  const attest = (
    signed: ReturnType<typeof statement>,
    key = provider.privateKey,
  ) => ({
    providerSnapshotAttestation: {
      ...signed,
      providerSignature: sign(
        null,
        Buffer.from(canonicalJson(signed)),
        key,
      ).toString("base64url"),
    },
  });

  const kept = { a: "current", b: "current", c: "current" };

  test("with a missing page deletes and marks nothing", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    await knowIssues(hub, ["a", "b", "c"]);
    const scan = await connector.scan();
    expect(await submit(connector, page(scan, 1, ["a"]))).toMatchObject({
      kind: "intake.accepted",
      payload: { acceptedCount: 1 },
    });
    expect(await submit(connector, page(scan, 3, [], true))).toEqual(
      refusal("stale-revision"),
    );
    expect(rows.known()).toEqual(kept);
    expect(hub.hub.inventoryScan(TRACKER, scan.scanBoundaryId)).toMatchObject({
      complete: false,
      issuedTo: connector.hostId,
    });
  });

  test("after its boundary expired deletes nothing, and no repeat extends it", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    await knowIssues(hub, ["a", "b", "c"]);
    const scan = await connector.scan("start");
    expect(scan.expiresAtMs - scan.issuedAtMs).toBe(15 * 60_000);
    const first = await submit(connector, page(scan, 1, ["a"]), "page-1");
    scratch.advance(10 * 60_000);
    expect(await connector.scan("start")).toEqual(scan);
    expect(await submit(connector, page(scan, 1, ["a"]), "page-1")).toEqual(
      first,
    );
    scratch.advance(5 * 60_000);
    expect(await connector.scan("start")).toEqual(scan);
    expect(await submit(connector, page(scan, 2, [], true))).toEqual(
      refusal("scan-boundary-expired"),
    );
    expect(rows.known()).toEqual(kept);
  });

  test("is filled only by the connector and the grant it was issued to", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    const other = await enrollConnector(
      scratch,
      hub,
      "other",
      reportingScope([{ ...trackerBinding, scope: "support" }]),
    );
    const scan = await connector.scan();
    expect(await submit(other, page(scan, 1, ["a"]))).toEqual(
      refusal("outside-scope"),
    );
    await hub.admin.changeGrant({
      hostId: connector.hostId,
      scope: reportingScope([
        { ...trackerBinding, trackerFactFamilies: ["issue-state", "labels"] },
      ]),
      ownerEligible: false,
      actor: "operator",
    });
    for (const grantRevision of [scan.grantRevision, scan.grantRevision + 1])
      expect(
        await submit(
          connector,
          page({ ...scan, grantRevision }, 1, ["a"], true),
        ),
      ).toEqual(refusal("grant-stale"));
  });

  test("cannot be finished by the connector that replaced its own", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    const connector = await enrollConnector(scratch, hub);
    const scan = await connector.scan();
    await hub.admin.revokeHost({
      hostId: connector.hostId,
      actor: "operator",
    });
    const successor = await enrollConnector(scratch, hub, "successor");
    expect(await submit(successor, page(scan, 1, ["a"], true))).toEqual(
      refusal("outside-scope"),
    );
  });

  test("marks what a whole scan missed and hands it to the Hub's reader", async () => {
    using scratch = enrollmentScratch();
    const missing: unknown[] = [];
    await using hub = await openHub(scratch, "hub", {
      connectors: {
        sources: {
          wake: () => undefined,
          confirmMissing: (scan) => missing.push(scan),
        },
      },
    });
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    await knowIssues(hub, ["a", "b", "c"]);
    const scan = await connector.scan();
    await submit(connector, page(scan, 1, ["a"]));
    const last = page(scan, 2, ["b"], true);
    await submit(connector, last, "last");
    await submit(connector, last, "last");
    expect(rows.known()).toEqual({ ...kept, c: "stale-unverified" });
    const listed = {
      partition: TRACKER,
      scope: { kind: "issues", namespace: "team" },
      scanBoundaryId: scan.scanBoundaryId,
      grantRevision: scan.grantRevision,
      pages: 2,
    };
    expect(missing).toEqual([{ ...listed, attested: false }]);

    // A Hub that stopped before its reader was done asks again while the
    // boundary lives.
    await hub.restart();
    await until(() => missing.length > 1);
    expect(missing.slice(1)).toEqual([expect.objectContaining(listed)]);
    scratch.advance(15 * 60_000);
    await hub.restart();
    await Bun.sleep(50);
    expect(missing).toHaveLength(2);
  });

  test("is asked about again while its boundary lives, unless a later one is whole", async () => {
    using scratch = enrollmentScratch();
    const clock = createScriptedClock();
    const missing: string[] = [];
    await using hub = await openHub(scratch, "hub", {
      connectors: {
        clock: { ...clock, wallMs: scratch.clock.now },
        sources: {
          wake: () => undefined,
          confirmMissing: (scan) => missing.push(scan.scanBoundaryId),
        },
      },
    });
    const connector = await enrollConnector(scratch, hub);
    await knowIssues(hub, ["a", "b"]);
    const earlier = await connector.scan();
    const later = await connector.scan();
    await submit(connector, page(later, 1, ["a"], true));
    await submit(connector, page(earlier, 1, ["a"], true));
    missing.length = 0;

    const pass = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 30_000) {
        await until(() => clock.pendingSleeps() > 0);
        scratch.advance(30_000);
        await clock.advance(30_000);
      }
      await until(() => clock.pendingSleeps() > 0);
    };
    await pass(4 * 60_000);
    expect(missing).toEqual([]);
    await pass(60_000);
    expect(missing).toEqual([later.scanBoundaryId]);
    await pass(10 * 60_000);
    expect(missing).toHaveLength(2);
  });

  test(
    "that missed more than one write can mark is settled without another request",
    async () => {
      using scratch = enrollmentScratch();
      await using hub = await openHub(scratch, "hub");
      const connector = await enrollConnector(scratch, hub);
      using rows = openRows(hub);
      const ids = Array.from({ length: 450 }, (_, id) => `i${id}`);
      await knowIssues(hub, ["here", ...ids]);
      const scan = await connector.scan();
      await submit(connector, page(scan, 1, ["here"], true));
      const verifications = () => Object.values(rows.known());
      await until(() => !verifications().slice(1).includes("current"));
      expect(rows.known().here).toBe("current");
      expect(new Set(ids.map((id) => rows.known()[id]))).toEqual(
        new Set(["stale-unverified"]),
      );
    },
    // 451 sequential durable source-read commits plus multi-batch settlement.
    30_000 + 450 * 300,
  );

  // The deadline covers the durable source reads and both removal batches
  // on a loaded runner.
  test("removes many rows in writes that the recovery log has room for", async () => {
    using scratch = enrollmentScratch();
    const logged: number[] = [];
    await using hub = await openHub(scratch, "hub", {
      connectors: { config: pinned },
      wrapLog: (log) => ({
        ...log,
        append(entry) {
          logged.push(entry.payload.byteLength);
          return log.append(entry);
        },
      }),
    });
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    // The existing rows nearly fill the byte budget on their own. Writing
    // the deletion records as well must push one removal to the next batch.
    const ids = Array.from({ length: 36 }, (_, id) => `i${id}`);
    // As many labels and links as a read may carry. The log escapes each
    // character of these labels twice.
    await knowIssues(
      hub,
      ids,
      {
        issueLabels: Array.from({ length: 64 }, (_, n) =>
          `${n}`.padEnd(64, "\u0001"),
        ),
        blockedBy: Array.from({ length: 64 }, (_, n) => ({
          trackerInstanceId: "tracker",
          namespace: "team",
          issueId: `blocker-${n}`,
          issueKey: `TEAM-${n}`,
        })),
        // A removal also rewrites the history kept of the item.
        deliveryHistory: {
          coverage: "complete",
          events: Array.from({ length: 64 }, (_, n) => ({
            eventKind: "scope" as const,
            eventId: `scope-${n}`,
            revision: 1,
            occurredAtMs: 900,
            criteriaDigest: `sha256:${"e".repeat(64)}`,
            requiredPulls: Array.from({ length: 8 }, (_, pull) => ({
              forgeId: "forge",
              repo: "sample/widgets",
              prNumber: pull + 1,
            })),
          })),
        },
      },
      "repository",
    );
    const scan = await connector.scan();
    logged.length = 0;
    expect(
      await submit(connector, {
        ...page(scan, 1, [], true),
        consistencyMode: "consistent-snapshot",
        ...attest(statement(scan, [[]], scratch.clock.now())),
      }),
    ).toMatchObject({ kind: "intake.accepted" });
    await until(() => Object.keys(rows.known()).length === 0);
    expect(logged.filter((bytes) => bytes > 128 * 1024)).toHaveLength(2);
    const largest = Math.max(...logged);
    expect(largest).toBeGreaterThan(7 * 1024 * 1024);
    expect(largest).toBeLessThan(9 * 1024 * 1024);
  }, 60_000);

  test("a snapshot its provider signed deletes what it leaves out, an unproven one nothing", async () => {
    using scratch = enrollmentScratch();
    const stranger = generateKeyPairSync("ed25519");
    await using hub = await openHub(scratch, "hub", {
      connectors: { config: pinned },
    });
    const connector = await enrollConnector(scratch, hub);
    using rows = openRows(hub);
    await knowIssues(hub, ["a", "b", "c"]);
    const scan = await connector.scan();
    const signed = statement(scan, [["a"], ["b"]], scratch.clock.now());
    const snapshot = (pageSeq: number, ids: string[], last: boolean) => ({
      ...page(scan, pageSeq, ids, last),
      consistencyMode: "consistent-snapshot",
    });
    const final = snapshot(2, ["b"], true);
    expect(await submit(connector, snapshot(1, ["a"], false))).toMatchObject({
      kind: "intake.accepted",
    });
    for (const unproven of [
      {},
      attest(signed, stranger.privateKey),
      attest({ ...signed, providerId: "unpinned" }),
      attest({ ...signed, totalPages: 3 }),
      attest({ ...signed, pageChainDigest: `sha256:${"0".repeat(64)}` }),
      attest({ ...signed, baselineEvidenceRevision: 1 }),
      // Taken before the scan began, so it misses what the Hub learned since.
      attest({ ...signed, generatedAtMs: scan.issuedAtMs - 1 }),
    ]) {
      expect(await submit(connector, { ...final, ...unproven })).toEqual(
        refusal("invalid-request"),
      );
      expect(rows.known()).toEqual(kept);
    }
    expect(
      await submit(connector, { ...final, ...attest(signed) }),
    ).toMatchObject({ kind: "intake.accepted" });
    expect(rows.known()).toEqual({ a: "current", b: "current" });
  });
});
