import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  claimGithubFill,
  observeGithubFillClaim,
} from "../../packages/dispatcher/src/host/github-fill-claim.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { IssueIneligible } from "../../packages/dispatcher/src/host/issue.ts";
import type { Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type { Effect } from "../../packages/dispatcher/src/effects/ledger.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { launch, openLedger } from "./hub-effects-fixture.ts";
import { providerRefusalFor } from "../../packages/hub/src/program/provider-policy.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import { claim, ISSUE, openOffers } from "./hub-offers-fixture.ts";
import { baseAnswer, issueAnswer, list, success } from "./hub-read-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";

const forgeId = "github.com";
const readyLabel = "ready for fill";
const pickupLabel = "pickup";
const writer = { __typename: "User", login: "writer", databaseId: 514 };
const workId = (number: number) => `issue:${forgeId}:${REPO_ID}:${number}`;
const { signal } = new AbortController();
const label = (name: string) => ({ name });

async function openIdleQueue() {
  const offers = await openOffers({
    forgeId,
    pickupLabel,
    checkProviderPolicy: true,
  });
  const { hub, host, scratch, source, reads, inTurn } = offers;
  await offers.join();
  const items = new Map<number, readonly string[]>();
  const assigned = new Map<number, string[]>();
  const revisions = new Map<number, string>();
  const assignmentEvents = new Map<number, readonly object[]>();
  reads.answer("JigIssue", ({ variables }) => {
    const number = Number(variables.number);
    const reply = issueAnswer({
      number,
      labels: list((items.get(number) ?? []).map(label)),
      assignees: list(
        (assigned.get(number) ?? []).map((login) => ({
          __typename: "User",
          login,
          databaseId: 514,
        })),
      ),
      ...(revisions.has(number) ? { updatedAt: revisions.get(number) } : {}),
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
  reads.answer("JigReviewPermission", () =>
    success({
      permission: "write",
      user: { type: "User", login: writer.login, id: writer.databaseId },
    }),
  );
  reads.answer("JigIdleFill", ({ variables }) => {
    const number = Number(variables.number);
    const assignees = assigned.get(number) ?? [];
    return success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        issue: {
          number,
          state: "OPEN",
          updatedAt: revisions.get(number),
          issueType: { name: "Bug" },
          assignees: {
            totalCount: assignees.length,
            nodes: assignees.map((login) => ({ login })),
          },
          subIssues: { totalCount: 0 },
          blockedBy: list([]),
          labels: list((items.get(number) ?? []).map(label)),
          timelineItems: {
            nodes: [
              {
                __typename: "LabeledEvent",
                label: label(readyLabel),
                actor: number === 13 ? null : writer,
              },
            ],
          },
          assignmentEvents: { nodes: assignmentEvents.get(number) ?? [] },
        },
      },
    });
  });
  const configured = Object.assign(source, {
    repositories: source.repositories.map((repo) => ({
      ...repo,
      idleFill: { readyLabel, limit: 1 },
    })),
  });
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
    assigned,
    revisions,
    assignmentEvents,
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

test.each([
  "unchanged",
  "lost acknowledgement",
  "unrelated assignment during lost acknowledgement",
  "reassigned during lost acknowledgement",
  "changed before first launch",
  "changed before claim",
  "changed before launch",
] as const)(
  "settled factory assignment after pre-launch refusal and restart (%s)",
  async (change) => {
    await using queue = await openIdleQueue();
    await queue.read(14, [readyLabel]);
    await queue.evaluate();
    const served = await queue.feed.poll(null);
    const event = served.events[0];
    if (event?.kind !== "work.offered") throw new Error("Missing first offer");
    const dispatcher = hostHub(queue.host.state, queue.scratch.clock);
    const take = (offer: Offer) =>
      dispatcher.claim({
        idempotencyKey: offer.offerId,
        offerId: offer.offerId,
        workId: offer.workId,
        expectedEvidenceRevision: offer.evidenceRevision,
        evaluationGeneration: offer.evaluationGeneration,
        grantRevision: offer.grantRevision,
      });
    const grant = await take(event.payload);
    let assignments = 0;
    const wrongActor =
      change === "unrelated assignment during lost acknowledgement";
    const changedDuringRecovery =
      change === "reassigned during lost acknowledgement";
    const lostAcknowledgement =
      change === "lost acknowledgement" || wrongActor || changedDuringRecovery;
    const firstLaunch = change === "changed before first launch";
    let unavailable = false;
    let failNextRead = false;
    const updatedAtMs = Math.floor(queue.scratch.clock.now() / 1000) * 1000;
    const updatedAt =
      Temporal.Instant.fromEpochMilliseconds(updatedAtMs).toString();
    const appliedAssignment = {
      __typename: "AssignedEvent",
      createdAt: updatedAt,
      assignee: { login: "factory" },
    };
    let assignees: { login: string }[] = [];
    const { repo } = ISSUE;
    using forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server) {
        const url = new URL(request.url);
        const repository = `/repos/${repo}`;
        const issuePath = `${repository}/issues/14`;
        const fields = () => ({
          number: 14,
          state: "open",
          assignees,
          labels: [label(readyLabel)],
          updated_at: updatedAt,
          repository_url: server.url.origin + repository,
        });
        if (url.pathname === "/user") return Response.json({ id: 815 });
        if (url.pathname === `${issuePath}/events`) {
          const assignment = {
            event: "assigned",
            created_at: updatedAt,
            actor: { id: wrongActor ? 816 : 815 },
            assignee: { login: "factory" },
          };
          if (url.searchParams.get("page") === "1")
            return Response.json([assignment], {
              headers: {
                Link: `<${server.url.origin}${issuePath}/events?per_page=100&page=2>; rel="next"`,
              },
            });
          return Response.json(
            changedDuringRecovery
              ? [{ ...assignment, event: "unassigned" }, assignment]
              : [],
          );
        }
        if (url.pathname === repository)
          return Response.json({ id: Number(REPO_ID), full_name: repo });
        if (url.pathname === `${issuePath}/dependencies/blocked_by`)
          return Response.json([]);
        if (
          url.pathname === `${issuePath}/assignees` &&
          request.method === "POST"
        ) {
          expect(await request.json()).toEqual({ assignees: ["factory"] });
          assignments++;
          assignees = [{ login: "factory" }];
          if (lostAcknowledgement) {
            unavailable = true;
            return new Response(null, { status: 503 });
          }
          failNextRead = !firstLaunch;
          return Response.json(fields(), { status: 201 });
        }
        if (url.pathname === issuePath) {
          if (unavailable) return new Response(null, { status: 503 });
          if (failNextRead) {
            failNextRead = false;
            return new Response(null, { status: 503 });
          }
          return Response.json(fields());
        }
        return new Response(null, { status: 404 });
      },
    });
    const tokenPath = join(queue.scratch.directory, "fake-forge-token");
    writeFileSync(tokenPath, "test-fixture-only", { mode: 0o600 });
    const settings = {
      repositories: [repo],
      tokenFiles: { "example-owner": tokenPath },
      committer: { name: "Fixture", email: "fixture@example.com" },
      approval: false,
      resolveThreads: [],
      forge: { api: forge.url.origin, git: forge.url.origin },
    };
    const reassign = () =>
      queue.assignmentEvents.set(14, [
        { __typename: "UnassignedEvent", createdAt: updatedAt },
        appliedAssignment,
      ]);
    {
      using ledger = openLedger(
        join(queue.scratch.directory, "host"),
        INSTANCE_ID,
        queue.scratch.clock.now,
      );
      const claimed = claimGithubFill(
        settings,
        ledger,
        event.payload,
        grant,
        signal,
        queue.scratch.clock.now,
      );
      if (firstLaunch) {
        await claimed;
        queue.assigned.set(14, ["factory"]);
        queue.revisions.set(14, updatedAt);
        reassign();
        expect(
          await ledger.perform(grant, launch, async () => {
            throw new Error("The changed assignment reached launch");
          }),
        ).toMatchObject({ state: "not-started" });
        await dispatcher.release(grant, "source-ineligible");
        return;
      }
      await expect(claimed).rejects.toBeInstanceOf(IssueIneligible);
      expect(assignments).toBe(1);
      expect(assignees).toEqual([{ login: "factory" }]);
    }
    if (lostAcknowledgement) {
      unavailable = false;
      using recovered = openLedger(
        join(queue.scratch.directory, "host"),
        INSTANCE_ID,
        queue.scratch.clock.now,
        {
          observe: ({ request }, handoffAtMs) =>
            request.effectKind === "tracker.write"
              ? observeGithubFillClaim(
                  settings,
                  { workId: request.workId, target: request.target },
                  queue.scratch.clock.now,
                  handoffAtMs,
                )
              : undefined,
        },
      );
      await recovered.recover();
      if (wrongActor || changedDuringRecovery) {
        expect(recovered.journal.unsettled()).toMatchObject([
          { step: "uncertain" },
        ]);
        expect(
          queue.hub.hub.idleFillAssignmentRevision(workId(14), "factory"),
        ).toBeUndefined();
        expect(assignments).toBe(1);
        return;
      }
    }
    await dispatcher.release(grant, "source-ineligible");
    await queue.hub.restart(Number(new URL(queue.hub.pin.hubUrl).port));
    queue.assigned.set(
      14,
      assignees.map(({ login }) => login),
    );
    queue.revisions.set(14, updatedAt);
    queue.assignmentEvents.set(14, [appliedAssignment]);
    queue.scratch.advance(1000);
    await queue.read(14, [readyLabel]);
    await createPickups({
      storage: queue.hub.hub,
      source: queue.configured,
      inTurn: queue.inTurn,
      label: pickupLabel,
      random: randomBytes,
      clock: { wallMs: queue.scratch.clock.now, sleep: async () => "elapsed" },
    }).evaluate(signal);
    const [retry] = (await queue.feed.poll(null)).events;
    expect(retry).toMatchObject({
      payload: {
        workId: workId(14),
        target: { idleFill: { assignmentRevision: updatedAtMs } },
      },
    });
    if (retry?.kind !== "work.offered") throw new Error("Missing retry offer");
    if (change === "changed before claim") {
      reassign();
      await expect(take(retry.payload)).rejects.toMatchObject({
        code: "offer-expired",
      });
      expect(assignments).toBe(1);
      return;
    }
    const renewed = await take(retry.payload);
    expect(renewed.attempt).toBe(grant.attempt + 1);
    expect(renewed.leaseId).not.toBe(grant.leaseId);
    using ledger = openLedger(
      join(queue.scratch.directory, "host"),
      INSTANCE_ID,
      queue.scratch.clock.now,
    );
    await claimGithubFill(
      settings,
      ledger,
      retry.payload,
      renewed,
      signal,
      queue.scratch.clock.now,
    );
    expect(assignments).toBe(1);

    let starts = 0;
    const start = async () => {
      starts++;
      return {
        applied: {
          kind: "launch-started" as const,
          workerRunId: "retry-run",
          startedAtMs: queue.scratch.clock.now(),
        },
      };
    };
    if (change === "changed before launch") {
      reassign();
      expect(await ledger.perform(renewed, launch, start)).toMatchObject({
        state: "not-started",
      });
      expect(starts).toBe(0);
      return;
    }
    expect(await ledger.perform(renewed, launch, start)).toMatchObject({
      state: "running",
      reported: true,
    });
    expect(starts).toBe(1);
    await ledger.exited(workId(14), renewed.attempt, {
      kind: "launch-exited",
      workerRunId: "retry-run",
      exitCode: 0,
      zeroLiveProcesses: true,
      exitedAtMs: queue.scratch.clock.now(),
    });
    await dispatcher.release(renewed, "host-shutdown");
    expect(
      queue.hub.hub.idleFillAssignmentRevision(workId(14), "factory"),
    ).toBeUndefined();
  },
);
