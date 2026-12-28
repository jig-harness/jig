import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  openHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  branch,
  claimInput,
  fixture,
  grant,
  observation,
  offer,
  propagate,
  sourcePosition,
  trusted,
  unchanged,
} from "./hub-storage-fixture.ts";

test("refuses confirmation and admission when the applied source delta is missing", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const position = sourcePosition(store);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(unchanged);
  expect(offer(store, "prepared", position, branch)).toEqual(accepted);
  f.db
    .query("UPDATE invalidation SET delta=?")
    .run(
      '{"entity":"mismatch","kind":"tracker","sourceRevision":1,"version":1}',
    );
  expect(offer(store, "mismatched", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(position, 125)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  f.db.exec("DELETE FROM invalidation");
  expect(store.confirmSourceInvalidation(position, 130)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(offer(store, "new", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.claimWork(claimInput("prepared"))).toEqual({
    ok: false,
    code: "stale-evidence",
  });
});

test("applies source invalidations in order, and webhook hints cannot authorize work", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const position = sourcePosition(store);
  const delivery = {
    partition: position.partition,
    target: position.target,
    receivedAtMs: 100,
    bodyDigest: `sha256:${"a".repeat(64)}`,
    authenticatedIdentity: "delivery",
    providerDeliveryId: "hint",
  };
  expect(() =>
    store.recordWebhookDelivery({
      ...delivery,
      providerDeliveryId: 7 as never,
    }),
  ).toThrow(/invalid Hub identifier/);
  expect(store.recordWebhookDelivery(delivery)).toEqual(accepted);
  expect(
    store.recordWebhookDelivery({
      ...delivery,
      providerDeliveryId: "other-hint",
    }),
  ).toEqual(unchanged);
  expect(
    store.recordWebhookDelivery({
      ...delivery,
      bodyDigest: `sha256:${"b".repeat(64)}`,
    }),
  ).toEqual({ ok: false, code: "revision-conflict" });
  const hint = { ...position, watermark: 2 };
  const confirmation = { ...position, watermark: 3 };
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 180)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.applySourceInvalidation(hint)).toEqual(accepted);
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 180)).toEqual(accepted);
  for (const observedAtMs of [
    observation.observedAtMs - 50,
    observation.observedAtMs,
    Date.now() - 1000,
    Date.now(),
    Date.now() + 1,
  ]) {
    expect(
      store.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: { ...observation, observedAtMs },
      }),
    ).toEqual(unchanged);
  }
  expect(
    f.db
      .query("SELECT latest FROM source_fence WHERE p=? AND target=?")
      .get(position.partition, position.target),
  ).toEqual({ latest: 2 });
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(confirmation, 180)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 195)).toEqual(unchanged);
  expect(offer(store, "pending", hint, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.nextSourceInvalidation(position.partition)).toBeUndefined();
});

test("records forge and CI observations in the canonical repository partition", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const forgeObservation = {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    prNumber: 7,
    sourceRevision: 1,
    observedAtMs: 120,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeableState: "clean",
    unresolvedThreadCount: 0,
    approvalEvidence: {
      baseRef: "main",
      forgeDecision: "approved",
      coverage: "partial",
      decisionChangedAtMs: 110,
      requirementsDigest: `sha256:${"c".repeat(64)}`,
      events: [] as never[],
    },
  } as const;
  expect(
    store.recordSourceObservation({
      trust: "trusted",
      coverage: "complete",
      kind: "forge",
      repositoryId: "repository",
      observation: forgeObservation,
    }),
  ).toEqual(accepted);
  const forgePosition = store.nextSourceInvalidation(
    repoPartition("forge", "repository"),
  );
  expect(forgePosition).toEqual({
    partition: repoPartition("forge", "repository"),
    target: '["pull",7]',
    watermark: 1,
  });
  const approval = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='approval'",
    )
    .get();
  expect(JSON.parse(approval?.body ?? "null")).toEqual({
    version: 1,
    decision: "approved",
    coverage: "partial",
    baseRef: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    decisionChangedAtMs: 110,
    requirementsDigest: `sha256:${"c".repeat(64)}`,
    reviewDigest: `sha256:${createHash("sha256").update("[]").digest("hex")}`,
  });
  expect(
    f.db.query("SELECT coverage FROM observation WHERE source='forge'").get(),
  ).toEqual({ coverage: "complete" });
  const ciObservation = {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    provider: "github-actions",
    runId: "run",
    runAttempt: 1,
    headSha: "a".repeat(40),
    checkName: "gates",
    sourceRevision: 1,
    observedAtMs: 130,
    status: "passed",
  } as const;
  const ci = {
    ...trusted,
    kind: "ci" as const,
    repositoryId: "repository",
    observation: ciObservation,
  };
  expect(store.recordSourceObservation(ci)).toEqual(accepted);
  const position = store.nextSourceInvalidation(
    repoPartition("forge", "repository"),
  );
  expect(position?.target).toBe(`["commit","${"a".repeat(40)}"]`);
  if (!position) throw new Error("missing CI invalidation");
  expect(
    f.db.query("SELECT coverage FROM observation WHERE source='ci'").get(),
  ).toEqual({ coverage: "complete" });
  expect(
    store.recordSourceObservation({
      ...ci,
      trust: "connector",
      observation: { ...ciObservation, checkName: "build" },
    }),
  ).toEqual(accepted);
  expect(
    store.recordSourceObservation({
      ...ci,
      observation: { ...ciObservation, observedAtMs: Date.now() + 1 },
    }),
  ).toEqual(unchanged);
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
  expect(
    store.nextSourceInvalidation(repoPartition("forge", "repository")),
  ).toEqual({ ...position, watermark: 2 });
  expect(
    store.recordSourceObservation({
      ...ci,
      observation: { ...ciObservation, checkName: "other" },
    }),
  ).toEqual(accepted);
  expect(
    f.db
      .query("SELECT latest FROM source_fence WHERE p=? AND target=?")
      .get(position.partition, position.target),
  ).toEqual({ latest: 3 });
});

test("trusted source revisions can confirm equal or newer connector hints", () => {
  for (const connectorRevision of [1, 2]) {
    using f = fixture();
    using store = openHubStorage(f.config);
    const confirmation = { ...trusted, kind: "tracker" as const, observation };
    expect(
      store.recordSourceObservation({
        ...confirmation,
        trust: "connector",
        observation: { ...observation, sourceRevision: connectorRevision },
      }),
    ).toEqual(accepted);
    expect(store.recordSourceObservation(confirmation)).toEqual(accepted);
    expect(store.recordSourceObservation(confirmation)).toEqual(unchanged);
    const hint = store.nextSourceInvalidation(
      trackerPartition(observation.sourceInstanceId),
    );
    if (!hint) throw new Error("missing connector invalidation");
    expect(store.applySourceInvalidation(hint)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(hint, 110)).toEqual(accepted);
    const position = { ...hint, watermark: 2 };
    expect(store.applySourceInvalidation(position)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
    expect(offer(store, "confirmed", position, branch)).toEqual(accepted);
    expect(
      store.recordSourceObservation({
        ...confirmation,
        trust: "connector",
        observation: {
          ...observation,
          sourceRevision: connectorRevision + 1,
          observedAtMs: 125,
        },
      }),
    ).toEqual(accepted);
    for (const observedAtMs of [
      observation.observedAtMs - 50,
      observation.observedAtMs,
      125,
      Date.now() - 1000,
      Date.now(),
      Date.now() + 1,
    ]) {
      expect(
        store.recordSourceObservation({
          ...confirmation,
          observation: { ...observation, observedAtMs },
        }),
      ).toEqual(unchanged);
    }
    const pendingHint = { ...hint, watermark: 3 };
    expect(
      store.nextSourceInvalidation(
        trackerPartition(observation.sourceInstanceId),
      ),
    ).toEqual(pendingHint);
    expect(store.applySourceInvalidation(pendingHint)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(pendingHint, 130)).toEqual(accepted);
    expect(offer(store, "hint", pendingHint, branch)).toEqual({
      ok: false,
      code: "stale-evidence",
    });
    const reread = {
      ...confirmation,
      observation: {
        ...observation,
        sourceRevision: connectorRevision + 1,
        observedAtMs: 140,
      },
    };
    expect(store.recordSourceObservation(reread)).toEqual(accepted);
    const confirmed = { ...hint, watermark: 4 };
    expect(store.applySourceInvalidation(confirmed)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(confirmed, 140)).toEqual(accepted);
    expect(offer(store, "confirmed-hint", confirmed, branch)).toEqual(accepted);
  }
});

test("legacy source rows without provenance require a fresh trusted read", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const input = { ...trusted, kind: "tracker" as const, observation };
  expect(store.recordSourceObservation(input)).toEqual(accepted);
  f.db.exec(`
    UPDATE observation SET event_id='[null,"item"]', details=json_remove(details,'$.trust','$.coverage');
    UPDATE invalidation SET delta=json_remove(delta,'$.trust','$.coverage');
  `);
  const legacy = store.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  if (!legacy) throw new Error("missing legacy invalidation");
  expect(store.applySourceInvalidation(legacy)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(legacy, 110)).toEqual(accepted);
  expect(offer(store, "legacy", legacy, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.recordSourceObservation(input)).toEqual(accepted);
  const position = { ...legacy, watermark: 2 };
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
  expect(offer(store, "refreshed", position, branch)).toEqual(accepted);
  for (const body of [
    "{",
    '{"version":1,"trust":"trusted","coverage":"complete","observation":{}}',
  ]) {
    f.db
      .query("UPDATE observation SET details=? WHERE event_id LIKE 'trusted:%'")
      .run(body);
    expect(offer(store, "corrupt", position, branch)).toEqual({
      ok: false,
      code: "stale-evidence",
    });
  }
});

test("connector observations are hints and cannot authorize work", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation({
      trust: "connector",
      coverage: "complete",
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  const position = store.nextSourceInvalidation(trackerPartition("tracker"));
  if (!position) throw new TypeError("expected the connector invalidation");
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 110)).toEqual(accepted);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  expect(offer(store, "connector-hint", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
});
