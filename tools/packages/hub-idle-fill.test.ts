import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type { Effect } from "../../packages/dispatcher/src/effects/ledger.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { launch } from "./hub-effects-fixture.ts";
import { providerRefusalFor } from "../../packages/hub/src/program/provider-policy.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, ISSUE, openOffers } from "./hub-offers-fixture.ts";
import { baseAnswer, issueAnswer, list, success } from "./hub-read-fixture.ts";

const forgeId = "github.com";
const readyLabel = "ready for fill";
const pickupLabel = "pickup";
const workId = (number: number) => `issue:${forgeId}:${REPO_ID}:${number}`;
const { signal } = new AbortController();
const label = (name: string) => ({ name });

async function openIdleQueue() {
  const offers = await openOffers({ forgeId });
  const { hub, host, scratch, source, reads, inTurn } = offers;
  await offers.join();
  const items = new Map<number, readonly string[]>();
  reads.answer("JigIssue", ({ variables }) => {
    const number = Number(variables.number);
    const reply = issueAnswer({
      number,
      labels: list((items.get(number) ?? []).map(label)),
      issueFieldValues: list([{ name: "High", field: { name: "Priority" } }]),
    });
    if (reply.kind !== "success") return reply;
    const { repository } = reply.value.data as { repository: object };
    return success({
      repository: {
        ...repository,
        priorityPolicy: {
          isTruncated: false,
          text: "issue_tracker: { facets: { priority: { store: native } } }",
        },
      },
    });
  });
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "dispatch: {identity: factory}",
    }),
  );
  const configured = {
    ...source,
    repositories: source.repositories.map((repo) => ({
      ...repo,
      idleFill: { readyLabel, limit: 1 },
    })),
    reader: {
      ...source.reader,
      idleFillEvidence: async (_r: unknown, number: number) =>
        number === 13
          ? undefined
          : { labels: items.get(number) ?? [], type: "Bug" },
    },
  };
  const pickups = createPickups({
    storage: hub.hub,
    source: configured,
    inTurn,
    label: pickupLabel,
    random: randomBytes,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" },
  });
  expect(
    await signedBy(host.state.current(), hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: "idle-fill-ready",
      payload: {
        hostSampleSeq: 1,
        sampledAtMs: scratch.clock.now(),
        availableSlots: 4,
        activeAttempts: 0,
        degraded: false,
        usableSlots: 4,
        idleFill: true,
      },
    })(),
  ).toMatchObject({ status: 200 });
  return {
    ...offers,
    configured,
    setLabels: (number: number, labels: readonly string[]) =>
      items.set(number, labels),
    evaluate: () => pickups.evaluate(signal),
    async read(number: number, labels: readonly string[]) {
      items.set(number, labels);
      expect(
        await reads.refresher.refresh({
          partition: trackerPartition(forgeId),
          target: issueTarget(String(REPO_ID), String(number)),
        }),
      ).toEqual({ kind: "refreshed" });
    },
  };
}

test("idle fill offers writer-marked work after ordinary work and shares its cap across passes", async () => {
  await using queue = await openIdleQueue();
  await queue.read(12, [pickupLabel]);
  for (const number of [13, 14, 15]) await queue.read(number, [readyLabel]);
  await queue.evaluate();
  await queue.evaluate();
  const served = await queue.feed.poll(null);
  expect(served.events).toMatchObject([
    { payload: { workId: workId(12) } },
    {
      payload: {
        workId: workId(14),
        target: { idleFill: { assignee: "factory", readyLabel } },
      },
    },
  ]);
  const [normal, fill] = served.events;
  if (!normal || !fill) return;
  expect(
    await claim(queue, { ...served, events: [fill] }, "fill-too-soon"),
  ).toMatchObject({ ok: false, code: "work-unavailable" });
  expect(
    await claim(queue, { ...served, events: [normal] }, "normal"),
  ).toMatchObject({ ok: true });
  expect(
    await claim(queue, { ...served, events: [fill] }, "fill"),
  ).toMatchObject({ ok: true });
  const reserve = (effect: Effect) => {
    const { hostId, incarnation, grantRevision } = queue.host.state.current();
    const nowMs = queue.scratch.clock.now();
    const request = { ...effect, workId: workId(14), attempt: 1 };
    return queue.hub.hub.reserveEffect({
      ...request,
      id: randomBytes(8).toString("hex"),
      hostId,
      boot: incarnation,
      grantRevision,
      authorityGeneration: 1,
      leaseId: "fill",
      expectedEvidenceRevision:
        fill.kind === "work.offered" ? fill.payload.evidenceRevision : 0,
      reservationId: randomBytes(16).toString("hex"),
      effectDigest: effectDigest(request),
      evidenceDeadlineAtMs: nowMs + 50_000,
      nowMs,
    });
  };
  const assign = (assignee: string): Effect => ({
    effectKind: "tracker.write",
    target: {
      action: "assign",
      sourceInstanceId: forgeId,
      itemId: "14",
      assignee,
      bodyDigest: digestOf(assignee),
      bindingAuthorityGeneration: 1,
    },
  });
  expect(await reserve(launch)).toMatchObject({
    ok: false,
    code: "effect-forbidden",
  });
  expect(await reserve(assign("someone-else"))).toMatchObject({
    ok: false,
    code: "effect-forbidden",
  });
  expect(await reserve(assign("factory"))).toMatchObject({ ok: true });
  await queue.evaluate();
  expect((await queue.feed.poll(null)).events).toEqual([]);

  const projection = createRecoveredWorkProjection({
    storage: queue.hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: queue.scratch.clock.now,
  });
  expect(
    await projection["work.show"]({ workId: workId(14) }, {
      access: { repositories: [ISSUE.repo], visibleHostIds: [] },
      signal,
    } as unknown as ViewerReadContext),
  ).toMatchObject({
    ok: true,
    value: { row: { reason: expect.stringContaining("Idle fill pickup.") } },
  });
});

test("readiness must be the current label application by a writer", async () => {
  const { readIdleFill } = await import(
    "../../packages/hub/src/intake/github-idle-fill.ts"
  );
  const { REPOSITORY } = await import("./hub-read-fixture.ts");
  const mark = {
    __typename: "LabeledEvent",
    label: { name: readyLabel },
    actor: { login: "writer" },
  };
  const read = (nodes: readonly object[], writer = true) =>
    readIdleFill(
      {
        page: async () => ({
          ok: true,
          value: {
            data: {
              repository: {
                databaseId: REPOSITORY.repositoryId,
                owner: { databaseId: REPOSITORY.ownerId },
                issue: {
                  number: 12,
                  state: "OPEN",
                  issueType: { name: "Bug" },
                  assignees: { totalCount: 0 },
                  subIssues: { totalCount: 0 },
                  blockedBy: list([]),
                  labels: list([label(readyLabel)]),
                  timelineItems: { nodes },
                },
              },
            },
          },
        }),
      } as unknown as Parameters<typeof readIdleFill>[0],
      {
        startAt: () => 0,
        read: async () => (writer ? 1 : undefined),
      },
      REPOSITORY,
      12,
      readyLabel,
    );
  expect(await read([mark])).toEqual({ labels: [readyLabel], type: "Bug" });
  expect(await read([mark], false)).toBeUndefined();
  expect(await read([mark, { __typename: "ReopenedEvent" }])).toBeUndefined();
  expect(await read([mark, { ...mark, label: null }])).toBeUndefined();
});

test("adding the ordinary pickup label at the source withdraws an idle pickup", async () => {
  await using queue = await openIdleQueue();
  await queue.read(14, [readyLabel]);
  await queue.evaluate();
  const {
    events: [fill],
  } = await queue.feed.poll(null);
  if (fill?.kind !== "work.offered") throw new Error("Expected an idle offer");
  const refusal = providerRefusalFor({ ...queue.configured, pickupLabel });
  expect(await refusal(fill.payload, signal)).toBeUndefined();
  queue.setLabels(14, [readyLabel, pickupLabel]);
  expect(await refusal(fill.payload, signal)).toBeString();
});
