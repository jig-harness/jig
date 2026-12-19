import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import {
  integration,
  readReply,
  writeRequest,
} from "../../packages/protocol/src/bindings/integration.ts";
import {
  type ApprovalReviewEvent,
  type CiObservation,
  type EffectReserveRequest,
  type ForgeObservation,
  type IntakeAcceptedReply,
  isIntakeAcceptedReply,
  type TrackerObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { HUB_SCHEMA_VERSION, startHub } from "../../packages/hub/src/server.ts";
import {
  createSourceIntakeHandlers,
  type IntegrationIntakeGrant,
  type SourceIntakeOptions,
} from "../../packages/hub/src/server/intake.ts";
import {
  openHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import {
  CLOCK_MS,
  INCARNATION,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";
import {
  sendRequest,
  signedRequest,
  verifyHubReply,
} from "./hub-server-wire.ts";

const credentialId = "test-integration";
const localhost = { hostname: "127.0.0.1", port: 0 };
const grant: IntegrationIntakeGrant = {
  revision: 1,
  expiresAtMs: CLOCK_MS + 60_000,
  sourceBindings: [
    {
      sourceInstanceId: "tracker",
      scope: "engineering",
      factFamilies: ["tracker"],
      trackerFactFamilies: ["issue-state", "links", "assignee", "labels"],
    },
    {
      sourceInstanceId: "forge",
      scope: "owner/repository",
      repositoryId: "repository",
      aliases: ["owner/old-name"],
      factFamilies: ["forge", "ci"],
      ciProviders: ["github-actions"],
    },
    {
      sourceInstanceId: "forge",
      scope: "owner/other",
      repositoryId: "other",
      factFamilies: ["forge"],
    },
  ],
};

type TrackerBatch = {
  kind: "tracker.observed";
  observations: TrackerObservation[];
};
type ForgeBatch = { kind: "forge.observed"; observations: ForgeObservation[] };
type CiBatch = { kind: "ci.observed"; observations: CiObservation[] };
type Batch = TrackerBatch | ForgeBatch | CiBatch;

const tracker: TrackerObservation = {
  sourceInstanceId: "tracker",
  itemId: "item",
  sourceRevision: 4,
  observedAtMs: CLOCK_MS,
  state: "open",
};

const forge: ForgeObservation = {
  sourceInstanceId: "forge",
  repo: "owner/repository",
  prNumber: 7,
  sourceRevision: 1,
  observedAtMs: CLOCK_MS,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeableState: "unknown",
  unresolvedThreadCount: 0,
};

interface IntakeFixture {
  readonly db: ReturnType<typeof fixture>["db"];
  readonly post: (path: string, body: string) => Promise<ResponseMessage>;
  readonly report: (batch: Batch) => Promise<ResponseMessage>;
}

type ResponseMessage = { status: number; body: string };

async function withIntake(
  run: (fixture: IntakeFixture) => Promise<void>,
  readGrant: SourceIntakeOptions["readGrant"] = () => grant,
  now: () => number = () => CLOCK_MS,
  onDefect?: (event: { readonly cause: unknown }) => void,
) {
  using f = fixture();
  const instance = {
    instanceId: INSTANCE_ID,
    generation: 1,
    manifestDigest: MANIFEST_DIGEST,
  };
  f.db
    .query("UPDATE instance_root SET instance_id=?, manifest_digest=?")
    .run(instance.instanceId, instance.manifestDigest);
  f.db
    .query("INSERT INTO partition_head VALUES (?, 'repo', 0, NULL, NULL)")
    .run(repoPartition("forge", "other"));
  using storage = openHubStorage({
    databasePath: f.config.databasePath,
    instance,
  });
  const connector = generateKeyPairSync("ed25519");
  const hubKey = generateKeyPairSync("ed25519");
  const nonces = new Set<string>();
  const unexpected: Record<string, () => never> = {};
  for (const name of Object.keys(host.routes)) {
    if (name === "work.claim" || name.startsWith("effect."))
      unexpected[name] = () => {
        throw new Error(`dispatched ${name} with an integration credential`);
      };
  }
  const started = await startHub({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    listeners: { host: localhost, webhooks: localhost, feed: localhost },
    startup: {
      expectedManifestDigest: MANIFEST_DIGEST,
      expectedPackageDigest: MANIFEST_DIGEST,
      packageDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: RECOVERY_EPOCH,
        quarantineActive: false,
      },
    },
    signingKey: hubKey.privateKey,
    now,
    ...(onDefect === undefined ? {} : { onDefect }),
    auth: {
      credential: ({ credentialId: caller }) =>
        caller === credentialId
          ? {
              instanceId: INSTANCE_ID,
              incarnation: INCARNATION,
              audience: "integration",
              publicKey: connector.publicKey,
            }
          : undefined,
      recordNonce: ({ nonce }) => {
        if (nonces.has(nonce)) return "reused";
        nonces.add(nonce);
        return "recorded";
      },
    },
    handlers: {
      host: {
        ...unexpected,
        ...createSourceIntakeHandlers({ storage, readGrant, now }),
      },
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const hub = started.value;
  let sequence = 0;
  async function post(path: string, body: string) {
    const signed = signedRequest(connector.privateKey, path, body, {
      credentialId,
    });
    const reply = await sendRequest(hub.listeners.host, signed.message);
    verifyHubReply(
      reply,
      hubKey.publicKey,
      signed.nonce,
      reply.status === 200 ? "intake.accepted" : "error",
    );
    return { status: reply.status, body: reply.bytes.toString("utf8") };
  }
  async function report({ kind, observations }: Batch) {
    const id = `page-${++sequence}`;
    const request = writeRequest(
      integration,
      kind,
      { kind, v: 1, id, payload: { idempotencyKey: id, observations } },
      { versions: [1] },
    );
    if (!request.ok) throw new Error(request.reason);
    const reply = await post(request.wire.path, request.wire.body);
    const decoded = readReply(integration, kind, reply.body);
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(decoded.message).toMatchObject({ replyTo: id });
    return reply;
  }
  try {
    await run({ db: f.db, post, report });
  } finally {
    expect(await hub.stop()).toEqual({ ok: true, value: undefined });
  }
}

function accepted(reply: ResponseMessage): IntakeAcceptedReply["payload"] {
  expect(reply.status, reply.body).toBe(200);
  const value: unknown = JSON.parse(reply.body);
  if (!isIntakeAcceptedReply(value)) throw new Error("invalid intake reply");
  return value.payload;
}

function refused(reply: ResponseMessage, status: number, code: string) {
  expect(reply.status, reply.body).toBe(status);
  expect(JSON.parse(reply.body)).toMatchObject({
    kind: "error",
    payload: { code },
  });
}

test("records signed tracker observations under their canonical namespace", async () => {
  await withIntake(async ({ db, report }) => {
    const triState = {
      ...tracker,
      itemId: "explicit",
      epicId: null,
      assignee: null,
      blockedBy: [],
      issueLabels: [],
    };
    const reply = accepted(
      await report({
        kind: "tracker.observed",
        observations: [tracker, triState],
      }),
    );
    expect(reply).toMatchObject({
      acceptedCount: 2,
      ignoredStaleCount: 0,
      assignedEvidenceRevisions: [
        { subjectId: "item", evidenceRevision: 1 },
        { subjectId: "explicit", evidenceRevision: 1 },
      ],
    });
    const rows = db
      .query<{ details: string }, []>(
        "SELECT details FROM observation WHERE source='tracker' ORDER BY event_id DESC",
      )
      .all();
    expect(rows.map(({ details }) => JSON.parse(details))).toEqual([
      {
        version: 1,
        trust: "connector",
        coverage: "unknown",
        observation: { ...tracker, namespace: "engineering" },
      },
      {
        version: 1,
        trust: "connector",
        coverage: "unknown",
        observation: { ...triState, namespace: "engineering" },
      },
    ]);
  });
});

test("rejects mixed and unauthorized repository batches before appending", async () => {
  await withIntake(async ({ db, report }) => {
    refused(
      await report({
        kind: "forge.observed",
        observations: [forge, { ...forge, repo: "owner/other" }],
      }),
      400,
      "invalid-request",
    );
    refused(
      await report({
        kind: "forge.observed",
        observations: [forge, { ...forge, repo: "owner/ungranted" }],
      }),
      403,
      "outside-scope",
    );
    expect(db.query("SELECT * FROM observation").all()).toEqual([]);
    expect(db.query("SELECT * FROM invalidation").all()).toEqual([]);
    expect(
      db.query("SELECT * FROM partition_head WHERE applied_seq <> 0").all(),
    ).toEqual([]);
  });
});

test("refuses a reporting credential at every work claim and effect route", async () => {
  await withIntake(async ({ post }) => {
    async function refuseHostCall(name: string, payload: object) {
      const request = writeRequest(
        host,
        name,
        { kind: name, v: 1, id: "host-call", payload },
        { versions: [1] },
      );
      if (!request.ok) throw new Error(request.reason);
      refused(
        await post(request.wire.path, request.wire.body),
        403,
        "outside-scope",
      );
    }
    await refuseHostCall("work.claim", {
      idempotencyKey: "test-claim",
      offerId: "a".repeat(32),
      workId: "test-work",
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      grantRevision: 1,
    });
    const reservation = {
      idempotencyKey: "test-reservation",
      workId: "test-work",
      attempt: 1,
      leaseId: "a".repeat(32),
      grantRevision: 1,
      expectedEvidenceRevision: 1,
      effectDigest: MANIFEST_DIGEST,
    };
    const requested: EffectReserveRequest["payload"][] = [
      {
        ...reservation,
        effectKind: "launch",
        target: {
          workflow: "pickup",
          model: "test-model",
          workspaceDigest: MANIFEST_DIGEST,
          bindingAuthorityGeneration: 1,
        },
      },
      {
        ...reservation,
        effectKind: "forge.write",
        target: {
          repo: forge.repo,
          prNumber: forge.prNumber,
          action: "comment",
          bodyDigest: MANIFEST_DIGEST,
          bindingAuthorityGeneration: 1,
        },
      },
      {
        ...reservation,
        effectKind: "tracker.write",
        target: {
          sourceInstanceId: tracker.sourceInstanceId,
          itemId: tracker.itemId,
          action: "assign",
          assignee: "test-assignee",
          bodyDigest: MANIFEST_DIGEST,
          bindingAuthorityGeneration: 1,
        },
      },
    ];
    for (const payload of requested)
      await refuseHostCall("effect.reserve", payload);
    for (const route of Object.values(host.routes)) {
      if (!route.name.startsWith("effect.") || route.name === "effect.reserve")
        continue;
      for (const endpoint of route.endpoints) {
        if (
          endpoint.listener === "host" &&
          endpoint.direction === "client-to-hub"
        )
          refused(
            await post(
              endpoint.path,
              JSON.stringify({
                kind: route.request?.kind,
                v: 1,
                id: "other-effect",
              }),
            ),
            403,
            "outside-scope",
          );
      }
    }
  });
});

test("resolves repository aliases and rolls back a conflict after earlier writes", async () => {
  await withIntake(async ({ db, report }) => {
    const second = { ...forge, repo: "owner/old-name", prNumber: 8 };
    expect(
      accepted(
        await report({
          kind: "forge.observed",
          observations: [forge, second],
        }),
      ).acceptedCount,
    ).toBe(2);
    refused(
      await report({
        kind: "forge.observed",
        observations: [
          { ...forge, prNumber: 9 },
          { ...forge, title: "Conflicting content at the same revision" },
        ],
      }),
      409,
      "stale-revision",
    );
    expect(
      db.query("SELECT binding FROM observation ORDER BY binding").all(),
    ).toEqual([{ binding: '["pull",7]' }, { binding: '["pull",8]' }]);
    expect(
      db.query("SELECT target FROM invalidation ORDER BY target").all(),
    ).toEqual([{ target: '["pull",7]' }, { target: '["pull",8]' }]);
    expect(
      db
        .query("SELECT applied_seq FROM partition_head WHERE p=?")
        .get(repoPartition("forge", "repository")),
    ).toEqual({ applied_seq: 1 });
    expect(
      accepted(
        await report({
          kind: "forge.observed",
          observations: [{ ...second, repo: forge.repo }],
        }),
      ).ignoredStaleCount,
    ).toBe(1);
  });
});

test("rechecks the grant in the deciding transaction", async () => {
  let lookups = 0;
  await withIntake(
    async ({ db, report }) => {
      refused(
        await report({ kind: "tracker.observed", observations: [tracker] }),
        403,
        "grant-stale",
      );
      expect(lookups).toBe(2);
      expect(db.query("SELECT * FROM observation").all()).toEqual([]);
      expect(db.query("SELECT * FROM invalidation").all()).toEqual([]);
    },
    (identity) => {
      expect(identity).toMatchObject({
        credentialId,
        instanceId: INSTANCE_ID,
        recoveryEpoch: RECOVERY_EPOCH,
        incarnation: INCARNATION,
        audience: "integration",
      });
      return ++lookups === 1 ? grant : { ...grant, revision: 2 };
    },
  );
});

test.each([
  {
    name: "grant expiry",
    elapsedMs: 100,
    expiresAtMs: CLOCK_MS + 100,
    status: 403,
    code: "grant-stale",
  },
  {
    name: "request deadline",
    elapsedMs: 5_000,
    expiresAtMs: grant.expiresAtMs,
    status: 504,
    code: "deadline-passed",
  },
])(
  "rolls back the intake batch on $name at commit",
  async ({ elapsedMs, expiresAtMs, status, code }) => {
    let time = CLOCK_MS;
    let lookups = 0;
    await withIntake(
      async ({ db, report }) => {
        refused(
          await report({
            kind: "tracker.observed",
            observations: [tracker, { ...tracker, itemId: "second" }],
          }),
          status,
          code,
        );
        expect(lookups).toBe(3);
        expect(db.query("SELECT * FROM observation").all()).toEqual([]);
        expect(db.query("SELECT * FROM source_fence").all()).toEqual([]);
        expect(db.query("SELECT * FROM invalidation").all()).toEqual([]);
        expect(
          db.query("SELECT * FROM partition_head WHERE applied_seq <> 0").all(),
        ).toEqual([]);
      },
      () => {
        // Initial admission and entry to the transaction both see a live grant.
        if (++lookups === 3) time += elapsedMs;
        return { ...grant, expiresAtMs };
      },
      () => time,
    );
  },
);

test("treats a corrupt persisted watermark as a Hub defect and rolls back", async () => {
  await withIntake(async ({ db, report }) => {
    db.exec(`
      CREATE TRIGGER corrupt_watermark AFTER INSERT ON source_fence
      BEGIN
        UPDATE source_fence SET latest=0 WHERE p=NEW.p AND target=NEW.target;
      END
    `);
    refused(
      await report({ kind: "tracker.observed", observations: [tracker] }),
      500,
      "internal-defect",
    );
    expect(db.query("SELECT * FROM observation").all()).toEqual([]);
    expect(db.query("SELECT * FROM source_fence").all()).toEqual([]);
    expect(db.query("SELECT * FROM invalidation").all()).toEqual([]);
  });
});

test("refuses ambiguous tracker scopes and ungranted tracker fact families", async () => {
  await withIntake(
    async ({ db, report }) => {
      for (const observation of [
        tracker,
        { ...tracker, namespace: "engineering", assignee: null },
      ])
        refused(
          await report({
            kind: "tracker.observed",
            observations: [observation],
          }),
          403,
          "outside-scope",
        );
      expect(db.query("SELECT * FROM observation").all()).toEqual([]);
    },
    () => ({
      ...grant,
      sourceBindings: ["engineering", "support"].map((scope) => ({
        sourceInstanceId: "tracker",
        scope,
        factFamilies: ["tracker"],
        trackerFactFamilies: ["issue-state"],
      })),
    }),
  );
});

const ci: CiObservation = {
  sourceInstanceId: forge.sourceInstanceId,
  repo: forge.repo,
  provider: "github-actions",
  runId: "run",
  runAttempt: 1,
  headSha: forge.headSha,
  checkName: "verify",
  status: "running",
  sourceRevision: 9,
  observedAtMs: CLOCK_MS,
};

test("binds CI evidence to each provider, attempt and head and ignores stale revisions", async () => {
  await withIntake(async ({ db, report }) => {
    const record = (observations: CiObservation[]) =>
      report({ kind: "ci.observed", observations });
    refused(
      await record([ci, { ...ci, provider: "buildkite" }]),
      403,
      "outside-scope",
    );
    expect(db.query("SELECT * FROM observation").all()).toEqual([]);
    expect(accepted(await record([ci])).assignedEvidenceRevisions).toEqual([
      { subjectId: ci.runId, evidenceRevision: 1 },
    ]);
    db.query("UPDATE observation SET event_id=? WHERE source='ci'").run(
      `connector:${JSON.stringify([ci.provider, ci.runId, ci.runAttempt, ci.checkName])}`,
    );
    expect(
      accepted(
        await record([
          ci,
          { ...ci, sourceRevision: 1 },
          { ...ci, sourceRevision: 1, headSha: "c".repeat(40) },
          { ...ci, sourceRevision: 1, runAttempt: 2 },
        ]),
      ),
    ).toMatchObject({
      acceptedCount: 2,
      ignoredStaleCount: 2,
      assignedEvidenceRevisions: [
        { subjectId: ci.runId, evidenceRevision: 1 },
        { subjectId: ci.runId, evidenceRevision: 2 },
      ],
    });
    expect(
      db
        .query(
          "SELECT revision FROM observation WHERE source='ci' ORDER BY revision",
        )
        .all(),
    ).toEqual([{ revision: 1 }, { revision: 1 }, { revision: 9 }]);
  });
});

test("checks intake count, byte and source time limits before recording", async () => {
  await withIntake(async ({ db, post, report }) => {
    const envelope = (observations: readonly CiObservation[]) =>
      JSON.stringify({
        kind: "ci.observed",
        v: 1,
        id: "ci-limit",
        payload: { idempotencyKey: "ci-limit", observations },
      });
    refused(
      await post(
        "/v1/intake/ci",
        envelope(Array.from({ length: 101 }, () => ci)),
      ),
      400,
      "invalid-request",
    );
    refused(
      await post("/v1/intake/ci", envelope([ci]).padEnd(256 * 1024 + 1)),
      413,
      "payload-too-large",
    );
    refused(
      await report({
        kind: "tracker.observed",
        observations: [{ ...tracker, observedAtMs: CLOCK_MS + 30_001 }],
      }),
      400,
      "invalid-request",
    );
    const landed = {
      eventId: "landed",
      revision: 1,
      occurredAtMs: CLOCK_MS,
      beforeSha: forge.baseSha,
      afterSha: "c".repeat(40),
    };
    refused(
      await report({
        kind: "forge.observed",
        observations: [{ ...forge, state: "open", landed }],
      }),
      400,
      "invalid-request",
    );
    refused(
      await report({
        kind: "forge.observed",
        observations: [
          {
            ...forge,
            state: "merged",
            landed: { ...landed, occurredAtMs: CLOCK_MS + 1 },
          },
        ],
      }),
      400,
      "invalid-request",
    );
    expect(db.query("SELECT * FROM observation").all()).toEqual([]);
  });
});

test("records connector approval decisions and deduplicates retained same-head events", async () => {
  await withIntake(async ({ db, report }) => {
    const approval: ApprovalReviewEvent = {
      eventId: "approved",
      revision: 1,
      occurredAtMs: CLOCK_MS - 2_000,
      reviewerId: "reviewer",
      reviewerKind: "human",
      actorId: "reviewer",
      actorKind: "human",
      reviewId: "review-1",
      reviewedHeadSha: forge.headSha,
      action: "approved",
    };
    const dismissal: ApprovalReviewEvent = {
      ...approval,
      eventId: "dismissed",
      action: "dismissed",
      occurredAtMs: CLOCK_MS - 1_000,
      actorId: "maintainer",
    };
    const reapproval: ApprovalReviewEvent = {
      ...approval,
      eventId: "reapproved",
      reviewId: "review-2",
      occurredAtMs: CLOCK_MS,
    };
    const observation = (
      sourceRevision: number,
      forgeDecision: NonNullable<
        ForgeObservation["approvalEvidence"]
      >["forgeDecision"],
      events: ApprovalReviewEvent[],
    ): ForgeObservation => ({
      ...forge,
      sourceRevision,
      approvalEvidence: {
        baseRef: "main",
        forgeDecision,
        coverage: "complete",
        events,
      },
    });
    const record = (item: ForgeObservation) =>
      report({ kind: "forge.observed", observations: [item] });
    const initial = observation(4, "approved", [approval]);
    expect(accepted(await record(initial)).assignedEvidenceRevisions).toEqual([
      { subjectId: "7", evidenceRevision: 1 },
    ]);
    for (const repeated of [initial, { ...initial, sourceRevision: 1 }])
      expect(accepted(await record(repeated))).toMatchObject({
        acceptedCount: 0,
        ignoredStaleCount: 1,
        assignedEvidenceRevisions: [],
      });
    const history = [approval, dismissal];
    expect(
      accepted(await record(observation(5, "review-required", history)))
        .assignedEvidenceRevisions,
    ).toEqual([{ subjectId: "7", evidenceRevision: 2 }]);
    expect(
      accepted(await record(observation(6, "unavailable", history)))
        .assignedEvidenceRevisions,
    ).toEqual([{ subjectId: "7", evidenceRevision: 3 }]);
    expect(
      accepted(
        await record(observation(7, "approved", [...history, reapproval])),
      ).assignedEvidenceRevisions,
    ).toEqual([{ subjectId: "7", evidenceRevision: 4 }]);

    refused(
      await report({
        kind: "forge.observed",
        observations: [
          { ...forge, prNumber: 8 },
          observation(8, "approved", [
            {
              ...approval,
              reviewerId: "different-reviewer",
              actorId: "different-reviewer",
            },
          ]),
        ],
      }),
      400,
      "invalid-request",
    );
    expect(
      db
        .query(
          "SELECT json_extract(body, '$.decision') AS decision FROM event_record WHERE family='approval' ORDER BY revision",
        )
        .all(),
    ).toEqual([
      { decision: "approved" },
      { decision: "review-required" },
      { decision: "unavailable" },
      { decision: "approved" },
    ]);
    expect(
      db
        .query(
          "SELECT json_extract(body, '$.action') AS action FROM event_record WHERE family='connector-approval' ORDER BY occurred_ms",
        )
        .all(),
    ).toEqual([
      { action: "approved" },
      { action: "dismissed" },
      { action: "approved" },
    ]);
    expect(
      db.query("SELECT * FROM observation WHERE binding='[\"pull\",8]'").all(),
    ).toEqual([]);
  });
});

test("exhausted storage sequence cannot be reported as a bad connector request", async () => {
  await withIntake(async ({ db, report }) => {
    db.exec(
      "UPDATE partition_head SET applied_seq=9007199254740991 WHERE p='tracker:tracker'",
    );
    refused(
      await report({ kind: "tracker.observed", observations: [tracker] }),
      500,
      "internal-defect",
    );
    expect(db.query("SELECT * FROM observation").all()).toEqual([]);
  });
});

test("complete tracker history cannot omit retained workflow transitions", async () => {
  await withIntake(async ({ report, db }) => {
    const start = {
      eventId: "start",
      eventKind: "workflow" as const,
      revision: 1,
      occurredAtMs: CLOCK_MS - 1,
      state: "draft",
    };
    const end = {
      ...start,
      eventId: "end",
      occurredAtMs: CLOCK_MS,
      state: "open",
    };
    const send = (sourceRevision: number, events: (typeof start)[]) =>
      report({
        kind: "tracker.observed",
        observations: [
          {
            ...tracker,
            sourceRevision,
            deliveryHistory: { coverage: "complete", events },
          },
        ],
      });
    accepted(await send(1, [start, end]));
    refused(await send(2, [end]), 400, "invalid-request");
    expect(db.query("SELECT revision FROM observation").values()).toEqual([
      [1],
    ]);
  });
});

test("a stale tracker report still validates its history and keeps the cause", async () => {
  const defects: unknown[] = [];
  await withIntake(
    async ({ report, db }) => {
      const start = {
        eventId: "start",
        eventKind: "workflow" as const,
        revision: 1,
        occurredAtMs: CLOCK_MS - 1,
        state: "draft",
      };
      const end = {
        ...start,
        eventId: "end",
        occurredAtMs: CLOCK_MS,
        state: "open",
      };
      const send = (sourceRevision: number, events: (typeof start)[]) =>
        report({
          kind: "tracker.observed",
          observations: [
            {
              ...tracker,
              sourceRevision,
              deliveryHistory: { coverage: "complete", events },
            },
          ],
        });
      accepted(await send(5, [start, end]));
      refused(await send(3, [end]), 400, "invalid-request");
      expect(db.query("SELECT revision FROM observation").values()).toEqual([
        [5],
      ]);
      expect(String(defects.at(-1))).toContain("missing retained workflow");
    },
    () => grant,
    () => CLOCK_MS,
    ({ cause }) => defects.push(cause),
  );
});

test("a missing source partition keeps its storage refusal as the cause", async () => {
  const defects: unknown[] = [];
  await withIntake(
    async ({ report, db }) => {
      db.exec("DELETE FROM partition_head WHERE p='tracker:tracker'");
      refused(
        await report({ kind: "tracker.observed", observations: [tracker] }),
        503,
        "recovery-paused",
      );
      expect(defects).toEqual([
        expect.objectContaining({ code: "missing-partition" }),
      ]);
      expect(db.query("SELECT * FROM observation").all()).toEqual([]);
    },
    () => grant,
    () => CLOCK_MS,
    ({ cause }) => defects.push(cause),
  );
});

test.each([true, false])(
  "retains disputed approval history without complete coverage, omitted=%s",
  async (omitted) => {
    await withIntake(async ({ report, db }) => {
      const event: ApprovalReviewEvent = {
        eventId: "submitted",
        revision: 2,
        occurredAtMs: CLOCK_MS,
        reviewerId: "reader",
        reviewerKind: "human",
        actorId: "reader",
        actorKind: "human",
        reviewId: "review",
        reviewedHeadSha: forge.headSha,
        action: "approved",
      };
      const send = (sourceRevision: number, events: ApprovalReviewEvent[]) =>
        report({
          kind: "forge.observed",
          observations: [
            {
              ...forge,
              sourceRevision,
              approvalEvidence: {
                baseRef: "main",
                forgeDecision: "approved",
                coverage: "complete",
                events,
              },
            },
          ],
        });
      accepted(await send(1, [event]));
      const disputed = omitted ? [] : [{ ...event, revision: 1 }];
      accepted(await send(2, disputed));
      expect(accepted(await send(2, disputed)).acceptedCount).toBe(0);
      accepted(await send(3, [event]));
      expect(
        db
          .query(
            "SELECT coverage,json_extract(details,'$.observation.approvalEvidence.coverage') FROM observation ORDER BY revision",
          )
          .values(),
      ).toEqual([
        ["complete", "complete"],
        ["unknown", "complete"],
        ["unknown", "complete"],
      ]);
    });
  },
);

test("scope commitments compare authorized repository aliases before storing claims", async () => {
  await withIntake(async ({ report, db }) => {
    const send = (other: string) =>
      report({
        kind: "tracker.observed",
        observations: [
          {
            ...tracker,
            deliveryHistory: {
              coverage: "partial",
              events: [
                {
                  eventKind: "scope",
                  eventId: "scope",
                  revision: 1,
                  occurredAtMs: CLOCK_MS,
                  criteriaDigest: `sha256:${"a".repeat(64)}`,
                  requiredPulls: ["owner/old-name", other].map((repo) => ({
                    forgeId: "forge",
                    repo,
                    prNumber: 1,
                  })),
                },
              ],
            },
          },
        ],
      });
    refused(await send("owner/repository"), 400, "invalid-request");
    accepted(await send("owner/other"));
    expect(
      db
        .query(
          "SELECT json_extract(body,'$.requiredPulls[0].repo') FROM event_record WHERE family='connector-history'",
        )
        .values(),
    ).toEqual([["owner/old-name"]]);
  });
});

test("merge corrections retain one identity or dispute the pull", async () => {
  await withIntake(async ({ report, db }) => {
    const send = (
      sourceRevision: number,
      eventId: string,
      revision: number,
      occurredAtMs = CLOCK_MS,
    ) =>
      report({
        kind: "forge.observed",
        observations: [
          {
            ...forge,
            state: "merged",
            sourceRevision,
            landed: {
              eventId,
              revision,
              occurredAtMs,
              beforeSha: forge.baseSha,
              afterSha: forge.headSha,
            },
          },
        ],
      });
    accepted(await send(1, "landed", 1));
    accepted(await send(2, "landed", 2, CLOCK_MS - 1));
    refused(await send(3, "landed", 2), 400, "invalid-request");
    expect(
      db
        .query(
          "SELECT COUNT(*) FROM event_record WHERE family='connector-dispute'",
        )
        .values(),
    ).toEqual([[0]]);
    accepted(await send(3, "other", 1));
    expect(
      db
        .query(
          "SELECT COUNT(*) FROM event_record WHERE family='connector-dispute'",
        )
        .values(),
    ).toEqual([[1]]);
    expect(
      db
        .query(
          "SELECT json_extract(details,'$.observation.landed.eventId') FROM observation ORDER BY revision",
        )
        .values(),
    ).toEqual([["landed"], ["landed"], ["other"]]);
  });
});
