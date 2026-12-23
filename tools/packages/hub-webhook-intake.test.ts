import { describe, expect, test } from "bun:test";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import {
  configuredSource,
  createBindingScope,
  createSourceRefresher,
  drainSourceInvalidations,
  notifyWork,
  startSourceSchedule,
} from "../../packages/hub/src/intake/index.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import { object } from "../../packages/hub/src/server/wire.ts";
import type {
  HubStorage,
  SourcePosition,
} from "../../packages/hub/src/storage/index.ts";
import {
  BASE,
  type Delivery,
  FOREIGN_REPO_ID,
  githubDelivery,
  HEAD,
  ISSUE_PARTITION,
  issueEvent,
  LINEAR_PARTITION,
  linearDelivery,
  openBindings,
  openIntake,
  pullEvent,
  REPO_ID,
  REPO_PARTITION,
  replied,
  repository,
  repositorySubject,
  reviewEvent,
  SECRETS,
  seedTrackerUnmanaged,
  TEAM,
  TEAM_SUBJECT,
  WORKSPACE,
  written,
} from "./hub-intake-fixture.ts";
import { CLOCK_MS, HubFixtureError } from "./hub-server-data.ts";
import { sendRequest } from "./hub-server-wire.ts";

const SKEW_MS = 300_000;
const PULL = '["pull",7]';

/** Both tables a new delivery touches in its own partition. */
const fenceAt = (latest: number) => ({
  p: REPO_PARTITION,
  target: PULL,
  latest,
});

describe("a delivery whose bytes prove nothing reaches no handler and writes nothing", () => {
  const signed = githubDelivery(pullEvent());
  const signature = signed.headers[0];
  if (!signature)
    throw new HubFixtureError("a signed delivery has a signature");
  const reserialized = JSON.stringify(JSON.parse(signed.body), null, 2);
  const tracker = linearDelivery(issueEvent());
  const at = (webhookTimestamp: unknown) =>
    linearDelivery(issueEvent({ webhookTimestamp }));
  const { webhookTimestamp: _, ...untimed } = issueEvent();

  const refusals: [string, "github" | "linear", Delivery, number, string][] = [
    [
      "a GitHub signature made with another secret",
      "github",
      githubDelivery(pullEvent(), { secret: "another-secret" }),
      401,
      "unauthorized",
    ],
    [
      "a GitHub body without a signature",
      "github",
      { ...signed, headers: signed.headers.slice(1) },
      401,
      "unauthorized",
    ],
    [
      "a GitHub body serialized again after signing",
      "github",
      { ...signed, body: reserialized },
      401,
      "unauthorized",
    ],
    [
      "unsigned GitHub bytes that are not even JSON",
      "github",
      { ...signed, body: "{not json" },
      401,
      "unauthorized",
    ],
    [
      "a second GitHub signature header, though both are valid",
      "github",
      { ...signed, headers: [signature, ...signed.headers] },
      400,
      "invalid-request",
    ],
    [
      "a GitHub body over 25 MiB",
      "github",
      {
        headers: [
          ...signed.headers,
          ["Content-Length", String(25 * 1024 * 1024 + 1)],
        ],
      },
      413,
      "payload-too-large",
    ],
    [
      "a Linear signature made with another secret",
      "linear",
      linearDelivery(issueEvent(), { secret: "another-secret" }),
      401,
      "unauthorized",
    ],
    [
      "a Linear body serialized again after signing",
      "linear",
      { ...tracker, body: JSON.stringify(issueEvent(), null, 1) },
      401,
      "unauthorized",
    ],
    [
      "a Linear delivery signed just before the skew window",
      "linear",
      at(CLOCK_MS - SKEW_MS - 1),
      401,
      "unauthorized",
    ],
    [
      "a Linear delivery signed just after the skew window",
      "linear",
      at(CLOCK_MS + SKEW_MS + 1),
      401,
      "unauthorized",
    ],
    [
      "a Linear body without a signed timestamp",
      "linear",
      linearDelivery(untimed),
      401,
      "unauthorized",
    ],
    [
      "a Linear timestamp that is text",
      "linear",
      at(String(CLOCK_MS)),
      401,
      "unauthorized",
    ],
    [
      "a stale Linear body beside a fresh unsigned timestamp header",
      "linear",
      {
        ...at(CLOCK_MS - SKEW_MS - 1),
        headers: [
          ...at(CLOCK_MS - SKEW_MS - 1).headers,
          ["Linear-Timestamp", String(CLOCK_MS)],
        ],
      },
      401,
      "unauthorized",
    ],
    [
      "signed Linear bytes that are not JSON",
      "linear",
      linearDelivery("{not json"),
      401,
      "unauthorized",
    ],
  ];

  test.each(refusals)("%s", async (_, source, request, status, result) => {
    await using hub = await openIntake();
    const before = written(hub.db);
    expect(replied(await hub.send(source, request))).toEqual({
      status,
      result,
    });
    expect(hub.handled).toEqual([]);
    expect(written(hub.db)).toEqual(before);
    expect(hub.serverDefects).toEqual([]);
  });

  test("a signed body that declares no length, once it passes 25 MiB", async () => {
    await using hub = await openIntake();
    const before = written(hub.db);
    const sized = (bytes: number): Delivery => {
      const padded = (length: number) =>
        pullEvent({ padding: "x".repeat(length) });
      const rest = JSON.stringify(padded(0)).length;
      const { body, headers } = githubDelivery(padded(bytes - rest));
      return { body, headers: [...headers, ["Transfer-Encoding", "chunked"]] };
    };
    const largest = 25 * 1024 * 1024;
    expect(replied(await hub.send("github", sized(largest + 1)))).toEqual({
      status: 413,
      result: "payload-too-large",
    });
    expect(hub.handled).toEqual([]);
    expect(written(hub.db)).toEqual(before);
    // One byte less is taken, so nothing but the bound refused it.
    expect(replied(await hub.send("github", sized(largest))).status).toBe(202);
  });
});

test("a tracker delivery is taken at both edges of the skew window", async () => {
  await using hub = await openIntake();
  for (const [action, webhookTimestamp] of [
    ["create", CLOCK_MS - SKEW_MS],
    ["update", CLOCK_MS + SKEW_MS],
  ] as const)
    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(issueEvent({ action, webhookTimestamp })),
        ),
      ),
    ).toEqual({ status: 200, result: "recorded" });
});

test("a rotation accepts the new and the old secret, then only the new one", async () => {
  const [current, previous] = SECRETS.github;
  {
    await using overlap = await openIntake();
    for (const [index, secret] of [current, previous].entries())
      expect(
        replied(
          await overlap.send(
            "github",
            githubDelivery(reviewEvent(9_000 + index), { secret }),
          ),
        ).status,
      ).toBe(202);
  }
  await using finished = await openIntake({ secrets: { github: [current] } });
  expect(
    replied(
      await finished.send(
        "github",
        githubDelivery(pullEvent(), { secret: previous }),
      ),
    ),
  ).toEqual({ status: 401, result: "unauthorized" });
  expect(finished.handled).toEqual([]);
});

test("an empty or missing secret accepts nothing", async () => {
  await using hub = await openIntake({ secrets: { github: [""] } });
  expect(
    replied(
      await hub.send("github", githubDelivery(pullEvent(), { secret: "" })),
    ).status,
  ).toBe(401);
  expect(
    replied(
      await hub.send("linear", linearDelivery(issueEvent(), { secret: "" })),
    ).status,
  ).toBe(401);
  expect(hub.handled).toEqual([]);
});

describe("a recorded delivery", () => {
  test("is one obligation and one fence step however often it arrives", async () => {
    await using hub = await openIntake();
    const delivery = githubDelivery(pullEvent());
    expect(replied(await hub.send("github", delivery))).toEqual({
      status: 202,
      result: "recorded",
    });
    await hub.drain();
    const once = written(hub.db);
    // A redelivery repeats the bytes. The unsigned headers may differ.
    expect(
      replied(
        await hub.send("github", {
          body: delivery.body,
          headers: [
            ...delivery.headers.slice(0, 1),
            ["X-GitHub-Event", "issues"],
            ["X-GitHub-Delivery", "another-delivery"],
          ],
        }),
      ),
    ).toEqual({ status: 200, result: "duplicate" });
    expect(written(hub.db)).toEqual(once);
    expect(once.fences).toEqual([fenceAt(1)]);
    expect(once.obligations).toEqual([
      { p: REPO_PARTITION, target: PULL, watermark: 1, applied: 1 },
    ]);
    expect(once.work).toEqual([
      { source_p: REPO_PARTITION, target: PULL, applied: 1 },
    ]);
  });

  test("knows a tracker event that is sent again with a new signed time", async () => {
    await using hub = await openIntake();
    const sent = (overrides: Record<string, unknown>) =>
      hub.send("linear", linearDelivery(issueEvent(overrides)));
    expect(replied(await sent({})).status).toBe(200);
    const once = written(hub.db);
    expect(
      replied(await sent({ webhookTimestamp: CLOCK_MS + 60_000 })),
    ).toEqual({ status: 200, result: "duplicate" });
    // The order of the keys says nothing about the event, at any depth.
    const { data, ...event } = issueEvent();
    const reordered = (fields: object) =>
      Object.fromEntries(Object.entries(fields).reverse());
    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery({
            data: reordered(data as object),
            ...reordered(event),
          }),
        ),
      ),
    ).toEqual({ status: 200, result: "duplicate" });
    expect(written(hub.db)).toEqual(once);
    // A change of any other field is another event, even at one update time.
    expect(
      replied(
        await sent({
          webhookTimestamp: CLOCK_MS + 60_000,
          updatedFrom: { priority: 2 },
        }),
      ).status,
    ).toBe(200);
  });

  test("keeps the unsigned delivery header as a hint only", async () => {
    await using hub = await openIntake();
    await hub.send(
      "github",
      githubDelivery(pullEvent(), { deliveryId: "hint-7" }),
    );
    const [stored] = written(hub.db).deliveries as { body: string }[];
    const event = JSON.parse(stored?.body ?? "{}");
    expect(event.providerDeliveryId).toBe("hint-7");
    expect(event.authenticatedIdentity).not.toContain("hint-7");
    expect(event.authenticatedIdentity).toContain(event.bodyDigest);
  });

  test("converges when events arrive out of order", async () => {
    const earlier = githubDelivery(
      pullEvent({
        before: BASE,
        pull_request: {
          id: 70_007,
          number: 7,
          head: { sha: BASE },
          updated_at: "2026-12-16T09:00:00Z",
        },
      }),
    );
    const later = githubDelivery(pullEvent());
    const settle = async (order: readonly Delivery[]) => {
      await using hub = await openIntake();
      for (const delivery of order) {
        await hub.send("github", delivery);
        await hub.drain();
      }
      const { fences, obligations, work } = written(hub.db);
      return { fences, obligations, work };
    };
    const ordered = await settle([earlier, later]);
    expect(ordered.fences).toEqual([fenceAt(2)]);
    expect(ordered.work).toEqual([
      { source_p: REPO_PARTITION, target: PULL, applied: 2 },
    ]);
    // Reversed, and with the first event redelivered last.
    expect(await settle([later, earlier, later])).toEqual(ordered);
  });

  test("keeps two reviews on one head and second apart", async () => {
    await using hub = await openIntake();
    for (const event of [
      reviewEvent(9_001),
      reviewEvent(9_002),
      reviewEvent(9_001, "dismissed"),
    ])
      expect(replied(await hub.send("github", githubDelivery(event)))).toEqual({
        status: 202,
        result: "recorded",
      });
    const { deliveries, fences } = written(hub.db);
    expect(deliveries).toHaveLength(3);
    expect(fences).toEqual([fenceAt(3)]);
  });

  test("names the item its signed body concerns", async () => {
    await using hub = await openIntake();
    const about = async (body: Record<string, unknown>) => {
      await hub.send(
        "github",
        githubDelivery({ repository: repository(), ...body }),
      );
      const { fences } = written(hub.db);
      return fences as { p: string; target: string }[];
    };
    const issue = { id: 1, number: 12, updated_at: "2026-12-16T10:00:00Z" };
    const comment = { id: 5 };
    await about({ action: "edited", issue });
    await about({
      action: "created",
      comment,
      issue: { ...issue, number: 8, pull_request: { url: "https://x.test" } },
    });
    await about({ action: "completed", check_run: { id: 3, head_sha: HEAD } });
    await about({ sha: BASE, context: "build", state: "success", id: 4 });
    await about({
      action: "blocked_by_added",
      blocked_issue: { ...issue, number: 13 },
      blocking_issue: issue,
    });
    const seen = await about({
      action: "blocking_added",
      blocked_issue: { ...issue, number: 14 },
      blocked_issue_repo: repository(FOREIGN_REPO_ID),
      blocking_issue: issue,
    });
    expect(seen.map(({ p, target }) => [p, target])).toEqual([
      [REPO_PARTITION, `["commit","${HEAD}"]`],
      [REPO_PARTITION, `["commit","${BASE}"]`],
      [REPO_PARTITION, '["pull",8]'],
      [ISSUE_PARTITION, `["${REPO_ID}","12"]`],
      [ISSUE_PARTITION, `["${REPO_ID}","13"]`],
    ]);
  });

  test("names the issue a tracker comment belongs to", async () => {
    await using hub = await openIntake();
    const comment = issueEvent({
      type: "Comment",
      data: { id: "comment-1", issue: { id: "issue-42", team: { id: TEAM } } },
    });
    expect(
      replied(await hub.send("linear", linearDelivery(comment))).status,
    ).toBe(200);
    expect(written(hub.db).fences).toEqual([
      { p: LINEAR_PARTITION, target: `["${TEAM}","issue-42"]`, latest: 1 },
    ]);
  });
});

test("acknowledges durable work while the downstream write is held past the sender deadline", async () => {
  const held = Promise.withResolvers<void>();
  const processing = Promise.withResolvers<void>();
  let draining: Promise<void> | undefined;
  await using hub = await openIntake({
    storage(storage) {
      const downstream = {
        ...storage,
        async applySourceInvalidation(position: SourcePosition) {
          processing.resolve();
          await held.promise;
          return storage.applySourceInvalidation(position);
        },
      };
      return {
        ...downstream,
        async recordWebhookDelivery(delivery) {
          const decision = storage.recordWebhookDelivery(delivery);
          draining = notifyWork(
            { storage: downstream, nowMs: () => CLOCK_MS },
            delivery.partition,
          );
          // At the acknowledgement boundary, an independent reader is
          // already trying to apply the durable obligation.
          await processing.promise;
          return decision;
        },
      };
    },
  });
  const deadline = AbortSignal.timeout(750);
  const elapsed = new Promise<void>((resolve) =>
    deadline.addEventListener("abort", () => resolve(), { once: true }),
  );
  try {
    expect(
      replied(
        await sendRequest(hub.webhooks, {
          path: "/webhooks/github",
          ...githubDelivery(pullEvent()),
          signal: deadline,
        }),
      ),
    ).toEqual({ status: 202, result: "recorded" });
    await elapsed;
    const { deliveries, obligations, work } = written(hub.db);
    expect(deliveries).toHaveLength(1);
    expect(obligations).toMatchObject([{ watermark: 1, applied: 0 }]);
    expect(work).toEqual([]);
  } finally {
    held.resolve();
    await draining;
  }
  expect(written(hub.db).work).toMatchObject([{ applied: 1 }]);
});

describe("a crash between the source and the work partition", () => {
  /** A storage whose named step fails once, after the delivery is durable. */
  const failingOnce =
    (step: "applySourceInvalidation" | "confirmSourceInvalidation") =>
    (storage: HubStorage) => {
      let failed = false;
      return {
        ...storage,
        [step](...input: [SourcePosition, number]) {
          if (!failed) {
            failed = true;
            throw new HubFixtureError("the process stopped here");
          }
          return storage[step](...input);
        },
      };
    };

  test.each([
    ["applySourceInvalidation", 0],
    ["confirmSourceInvalidation", 1],
  ] as const)("at %s is finished by the next drain", async (step, workRows) => {
    await using hub = await openIntake({ storage: failingOnce(step) });
    const delivery = githubDelivery(pullEvent());
    // The delivery is durable, so it is acknowledged and the fault reported.
    expect(replied(await hub.send("github", delivery)).status).toBe(202);
    await hub.drain();
    expect(hub.defects).toMatchObject([
      { stage: "drain", partition: REPO_PARTITION },
    ]);
    const crashed = written(hub.db);
    expect(crashed.obligations).toMatchObject([{ applied: 0 }]);
    expect(crashed.work).toHaveLength(workRows);
    expect(replied(await hub.send("github", delivery))).toEqual({
      status: 200,
      result: "duplicate",
    });
    await hub.drain();
    const { fences, obligations, work } = written(hub.db);
    expect(fences).toEqual([fenceAt(1)]);
    expect(obligations).toMatchObject([{ watermark: 1, applied: 1 }]);
    expect(work).toMatchObject([{ applied: 1 }]);
  });

  test("the source scheduler resumes an acknowledged delivery after restart", async () => {
    await using hub = await openIntake();
    expect(
      replied(await hub.send("github", githubDelivery(pullEvent()))),
    ).toEqual({
      status: 202,
      result: "recorded",
    });
    expect((await hub.stop()).ok).toBe(true);
    hub.storage[Symbol.dispose]();
    expect(written(hub.db).obligations).toMatchObject([{ applied: 0 }]);

    using reopened = hub.reopen();
    // The pass carries the obligation over beside its reads: wait for that.
    const resumed = Promise.withResolvers<void>();
    const storage: typeof reopened = {
      ...reopened,
      confirmSourceInvalidation(position, atMs) {
        const decision = reopened.confirmSourceInvalidation(position, atMs);
        resumed.resolve();
        return decision;
      },
    };
    const clock = createSystemClock();
    const options = { storage, nowMs: () => CLOCK_MS };
    const refresher = createSourceRefresher({ ...options, readers: [] });
    await using _schedule = startSourceSchedule({
      ...options,
      clock,
      sources: [configuredSource(repositorySubject(REPO_ID))],
      scope: hub.scope,
      refresher: {
        ...refresher,
        refreshPending: async () => [],
      },
      scanner: {
        scan: async () => ({
          kind: "completed",
          scanBoundaryId: "scan-1",
          pages: 1,
          deleted: [],
          kept: [],
        }),
        confirmMissing: () => Promise.resolve(),
      },
      onDefect: (defect) => {
        resumed.reject(new HubFixtureError(defect.cause));
      },
      recover: () => Promise.resolve(),
    });
    await resumed.promise;
    expect(written(hub.db).obligations).toMatchObject([
      { watermark: 1, applied: 1 },
    ]);
    expect(written(hub.db).work).toMatchObject([{ applied: 1 }]);
  });

  test("a bounded drain leaves subsequent obligations for the next pass", async () => {
    await using hub = await openIntake();
    for (const id of [1, 2])
      expect(
        replied(await hub.send("github", githubDelivery(reviewEvent(id)))),
      ).toEqual({
        status: 202,
        result: "recorded",
      });
    const options = { nowMs: () => CLOCK_MS };
    expect(
      await drainSourceInvalidations(hub.storage, REPO_PARTITION, {
        ...options,
        limit: 1,
      }),
    ).toEqual({ confirmed: 1, end: "stopped" });
    expect(
      await drainSourceInvalidations(hub.storage, REPO_PARTITION, options),
    ).toEqual({ confirmed: 1, end: "drained" });
    expect(written(hub.db).work).toMatchObject([{ applied: 2 }]);
  });
});

describe("scope", () => {
  test("a correctly signed delivery from a source of another Hub is refused", async () => {
    await using hub = await openIntake();
    const before = written(hub.db);
    // One repository is pinned to another Hub, the next was never bound.
    for (const repoId of [FOREIGN_REPO_ID, 1_003])
      expect(
        replied(
          await hub.send(
            "github",
            githubDelivery(pullEvent({ repository: repository(repoId) })),
          ),
        ),
      ).toEqual({ status: 401, result: "unauthorized" });
    expect(
      replied(
        await hub.send(
          "linear",
          linearDelivery(issueEvent({ organizationId: "workspace-2" })),
        ),
      ),
    ).toEqual({ status: 401, result: "unauthorized" });
    expect(written(hub.db)).toEqual(before);
  });

  test("a replay after the source moved to another Hub is refused", async () => {
    await using hub = await openIntake();
    const delivery = githubDelivery(pullEvent());
    expect(replied(await hub.send("github", delivery)).status).toBe(202);
    const before = written(hub.db);
    const moved = await hub.bindings.transfer(repositorySubject(REPO_ID), {
      fromInstanceId: "test-hub",
      toInstanceId: "other-hub",
      expectedGeneration: 1,
      unresolvedSends: 0,
      drained: true,
    });
    expect(moved).toMatchObject({ pinnedInstanceId: "other-hub" });
    expect(replied(await hub.send("github", delivery))).toEqual({
      status: 401,
      result: "unauthorized",
    });
    expect(written(hub.db)).toEqual(before);
  });

  const movedIssue = linearDelivery(
    issueEvent({
      data: { id: "issue-42", teamId: "team-2" },
      updatedFrom: { teamId: TEAM },
    }),
  );
  const asked = (db: Parameters<typeof written>[0]) =>
    written(db).obligations.map((row) => object(row)?.target);

  test("an issue that changed teams is read again in both", async () => {
    await using hub = await openIntake();
    await seedTrackerUnmanaged(hub.registry, WORKSPACE, "team-2");
    await hub.bindings.activate(
      {
        kind: "tracker",
        trackerInstanceId: WORKSPACE,
        trackerNamespace: "team-2",
      },
      { instanceId: "test-hub", unresolvedSends: 0 },
    );
    expect(replied(await hub.send("linear", movedIssue)).status).toBe(200);
    expect(asked(hub.db)).toEqual([
      issueTarget(TEAM, "issue-42"),
      issueTarget("team-2", "issue-42"),
    ]);
    const before = written(hub.db);
    expect(replied(await hub.send("linear", movedIssue)).status).toBe(200);
    expect(written(hub.db)).toEqual(before);
  });

  test("an issue that left for a team of another Hub is read again here", async () => {
    await using hub = await openIntake();
    await seedTrackerUnmanaged(hub.registry, WORKSPACE, "team-2");
    expect(replied(await hub.send("linear", movedIssue)).status).toBe(200);
    expect(asked(hub.db)).toEqual([issueTarget(TEAM, "issue-42")]);
  });

  /** An event that names its issue and no team. */
  const attachment = linearDelivery(
    issueEvent({
      type: "Attachment",
      data: { id: "attachment-1", issueId: "issue-42" },
    }),
  );
  const waiting = ({ storage }: { storage: HubStorage }) =>
    storage
      .pendingSourceRefreshes(LINEAR_PARTITION, 10, CLOCK_MS)
      .map(({ target }) => target);
  /** Keep a row of the issue under one team. */
  function know(storage: HubStorage, namespace: string) {
    const decision = storage.recordTrustedRead({
      captured: storage.captureSourceTarget({
        partition: LINEAR_PARTITION,
        target: issueTarget(namespace, "issue-42"),
      }),
      sourceUpdatedAtMs: CLOCK_MS,
      coverage: "complete",
      reads: [
        {
          kind: "tracker",
          observation: {
            sourceInstanceId: WORKSPACE,
            namespace,
            itemId: "issue-42",
            issueKey: "ENG-42",
            state: "Todo",
            observedAtMs: CLOCK_MS,
          },
        },
      ],
    });
    expect(decision.ok).toBe(true);
  }

  test("a tracker event without a team is about the issue the Hub keeps", async () => {
    await using hub = await openIntake();
    const before = written(hub.db);
    expect(replied(await hub.send("linear", attachment))).toEqual({
      status: 200,
      result: "ignored",
    });
    expect(written(hub.db)).toEqual(before);
    know(hub.storage, TEAM);
    expect(waiting(hub)).toEqual([]);
    expect(replied(await hub.send("linear", attachment)).status).toBe(200);
    expect(waiting(hub)).toEqual([issueTarget(TEAM, "issue-42")]);
  });

  test("a tracker event without a team is refused outside the served teams", async () => {
    await using hub = await openIntake();
    know(hub.storage, "team-2");
    await seedTrackerUnmanaged(hub.registry, WORKSPACE, "team-2");
    expect(replied(await hub.send("linear", attachment))).toEqual({
      status: 401,
      result: "unauthorized",
    });
    expect(waiting(hub)).toEqual([]);
  });

  test("a binding outage asks the source to send the delivery again", async () => {
    await using hub = await openIntake();
    const delivery = githubDelivery(pullEvent());
    const before = written(hub.db);
    hub.registry.failNextReads(50);
    const refused = await hub.send("github", delivery);
    expect(replied(refused)).toEqual({
      status: 503,
      result: "recovery-paused",
    });
    expect(written(hub.db)).toEqual(before);
    // The supervisor learns which source, and why.
    expect(hub.defects).toEqual([
      {
        stage: "scope",
        partition: REPO_PARTITION,
        cause: expect.stringContaining("authority-unverified"),
      },
    ]);
    hub.registry.failNextReads(0);
    expect(replied(await hub.send("github", delivery)).status).toBe(202);
  });
});

test("a verified answer about a source is reused only as long as allowed", async () => {
  const { registry, bindings } = await openBindings();
  let nowMs = CLOCK_MS;
  const scope = createBindingScope({
    registries: [bindings],
    instanceId: "test-hub",
    reuse: { forMs: 30_000, nowMs: () => nowMs },
  });
  const served = {
    kind: "served",
    authorityGeneration: 1,
    bindings: "registry",
  } as const;
  const unavailable = {
    kind: "unavailable" as const,
    cause: expect.stringContaining("authority-unverified"),
  };
  expect(await scope.check(TEAM_SUBJECT)).toEqual(served);
  registry.failNextReads(50);
  nowMs += 29_999;
  expect(await scope.check(TEAM_SUBJECT)).toEqual(served);
  // The answer is about that source alone.
  expect(await scope.check(repositorySubject(REPO_ID))).toEqual(unavailable);
  nowMs += 1;
  expect(await scope.check(TEAM_SUBJECT)).toEqual(unavailable);
  // An outage is never reused.
  registry.failNextReads(0);
  expect(await scope.check(TEAM_SUBJECT)).toEqual(served);
});

test("an authenticated event with no item to read is acknowledged without a record", async () => {
  await using hub = await openIntake();
  const before = written(hub.db);
  for (const [source, delivery] of [
    ["github", githubDelivery({ zen: "Keep it simple.", hook_id: 1 })],
    [
      "github",
      githubDelivery({ ref: "refs/heads/main", repository: repository() }),
    ],
    [
      "linear",
      linearDelivery(issueEvent({ type: "Project", data: { id: "p" } })),
    ],
  ] as const)
    expect(replied(await hub.send(source, delivery))).toEqual({
      status: 200,
      result: "ignored",
    });
  expect(written(hub.db)).toEqual(before);
});

test("a signed body without the IDs its event needs is refused", async () => {
  await using hub = await openIntake();
  const before = written(hub.db);
  for (const [source, delivery] of [
    ["github", githubDelivery({ repository: { name: "sample" } })],
    ["github", githubDelivery(pullEvent({ pull_request: { number: -1 } }))],
    ["linear", linearDelivery(issueEvent({ organizationId: undefined }))],
    ["linear", linearDelivery(issueEvent({ data: { id: "issue-42" } }))],
  ] as const)
    expect(replied(await hub.send(source, delivery))).toEqual({
      status: 400,
      result: "invalid-request",
    });
  expect(written(hub.db)).toEqual(before);
});

test("a storage refusal never acknowledges the delivery", async () => {
  for (const [code, status, result] of [
    ["busy", 503, "hub-busy"],
    ["missing-partition", 503, "recovery-paused"],
    ["recovery-paused", 503, "recovery-paused"],
  ] as const) {
    await using hub = await openIntake({
      storage: (storage) => ({
        ...storage,
        recordWebhookDelivery: () =>
          code === "busy"
            ? { ok: false, code, sqliteErrno: 5 }
            : { ok: false, code },
      }),
    });
    expect(
      replied(await hub.send("github", githubDelivery(pullEvent()))),
    ).toEqual({ status, result });
    expect(hub.defects).toEqual([
      { stage: "delivery", partition: REPO_PARTITION, cause: code },
    ]);
  }
});

test("a storage that breaks is reported without its message", async () => {
  await using hub = await openIntake({
    storage: (storage) => ({
      ...storage,
      recordWebhookDelivery: () => {
        throw Object.assign(new TypeError("value token-1234 is no string"), {
          code: "ERR_STORAGE",
        });
      },
    }),
  });
  const refused = await hub.send("github", githubDelivery(pullEvent()));
  expect(replied(refused).status).toBe(500);
  expect(hub.defects).toEqual([
    {
      stage: "delivery",
      partition: REPO_PARTITION,
      cause: "TypeError ERR_STORAGE",
    },
  ]);
});

test("a signed branch push is recorded once and does not enqueue a pull read by itself", async () => {
  await using hub = await openIntake();
  const push = githubDelivery({
    repository: repository(),
    ref: "refs/heads/main",
    before: BASE,
    after: HEAD,
    deleted: false,
  });
  expect(replied(await hub.send("github", push))).toMatchObject({
    status: 202,
  });
  expect(replied(await hub.send("github", push))).toMatchObject({
    status: 200,
  });
  const { deliveries, fences } = written(hub.db);
  expect(deliveries).toHaveLength(1);
  expect(fences).toEqual([]);
});

test("a signed deletion revokes the base even when a distinct delivery repeats the branch", async () => {
  await using hub = await openIntake();
  const body = {
    repository: repository(),
    ref: "refs/heads/main",
    before: BASE,
    after: "0".repeat(40),
    deleted: true,
  };
  const send = async (deliveryId: string) =>
    replied(await hub.send("github", githubDelivery(body, { deliveryId })));
  expect(await send("delete-one")).toMatchObject({ status: 202 });
  expect(await send("delete-one")).toMatchObject({ status: 200 });
  expect(await send("delete-two")).toMatchObject({ status: 202 });
  expect(hub.storage.baseMoveRevision(REPO_PARTITION)).toBe(2);
});
