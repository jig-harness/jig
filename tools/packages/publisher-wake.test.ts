// Scope: event-driven wakeup for the publisher and lease keeper so an attempt
// continues as soon as the Hub confirms a lease, releases a hold, reconnects,
// or delivers a dashboard approval instead of waiting out RETRY_MS.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import type { WorkPublicationApprovedEvent } from "../../packages/protocol/src/contract/entry.ts";
import {
  keepLease,
  openWake,
  pause,
} from "../../packages/dispatcher/src/host/lease.ts";
import type { Grant, Renewal } from "../../packages/dispatcher/src/host/hub.ts";
import { createPublisher } from "../../packages/dispatcher/src/publisher/publish.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  createPauses,
  Interrupted,
} from "../../packages/dispatcher/src/publisher/work.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";

const clock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep: () => Promise.resolve(),
};

const grant = (endsInMs = 90_000) =>
  ({ leaseId: "lease-wake", endsAtMs: clock.now() + endsInMs }) as Grant;

test("keepLease wakes listeners when an obstacle clears, changes, or recovers from failure", async () => {
  const answers: (Renewal | Error)[] = [
    {
      leaseId: "lease-wake",
      status: "work-stopped",
      stopReason: "hold",
      endsAtMs: clock.now() + 90_000,
    },
    {
      leaseId: "lease-wake",
      status: "work-stopped",
      stopReason: "hold",
      endsAtMs: clock.now() + 90_000,
    },
    {
      leaseId: "lease-wake",
      status: "renewed",
      endsAtMs: clock.now() + 90_000,
    },
    {
      leaseId: "lease-wake",
      status: "renewed",
      endsAtMs: clock.now() + 90_000,
    },
    new EnrollmentFailure("hub-unreachable", "Hub down"),
    {
      leaseId: "lease-wake",
      status: "renewed",
      endsAtMs: clock.now() + 90_000,
    },
  ];
  let step = 0;
  let calls = 0;
  const renew = async (): Promise<Renewal> => {
    const answer = answers[step] ?? answers[answers.length - 1];
    assert(answer !== undefined);
    step += 1;
    calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  await using lease = keepLease(
    { renew },
    clock,
    grant(),
    () => undefined,
    true,
  );
  expect(lease.obstacle()).toBe("hub");

  const nextRenew = async (target: number) => {
    lease.renewNow();
    await eventually(`renew #${target}`, () => calls >= target);
    // Let the post-await continuation in keepLease finish updating state.
    await Promise.resolve();
    await Promise.resolve();
  };

  // 1. Recovering "hub" -> "hold": obstacle changed, must wake immediately.
  const sig1 = lease.wakeSignal();
  expect(sig1.aborted).toBe(false);
  await nextRenew(1);
  await eventually("obstacle becomes hold", () => lease.obstacle() === "hold");
  expect(sig1.aborted).toBe(true);

  // 2. Still "hold" -> "hold": unchanged obstacle, must not wake spuriously.
  const sig2 = lease.wakeSignal();
  await nextRenew(2);
  expect(lease.obstacle()).toBe("hold");
  expect(sig2.aborted).toBe(false);

  // 3. "hold" -> cleared: must wake immediately.
  await nextRenew(3);
  await eventually("obstacle clears", () => lease.obstacle() === undefined);
  expect(sig2.aborted).toBe(true);

  // 4. Unobstructed -> unobstructed steady renewal: must not wake spuriously.
  const sig3 = lease.wakeSignal();
  await nextRenew(4);
  expect(sig3.aborted).toBe(false);

  // 5. Transient Hub outage followed by recovery wakes waiting publications.
  await nextRenew(5);
  expect(sig3.aborted).toBe(false);
  await nextRenew(6);
  await eventually("woken after Hub recovery", () => sig3.aborted);
  expect(sig3.aborted).toBe(true);
});

test("createPauses preserves growing backoff on early wake and interrupts on stop signal", async () => {
  await using host = publisherScratch();
  const publication = openPublications(host.state).of(
    "instance",
    host.request(host.propose(host.patch())).claim,
  );
  const stop = new AbortController();
  const woken = openWake();
  const requestedMs: number[] = [];
  const pauses = createPauses(
    {
      claim: host.request(host.propose(host.patch())).claim,
      signal: stop.signal,
      wake: woken.signal,
    },
    publication,
    {
      now: () => clock.now(),
      sleep: async (ms, signal) => {
        requestedMs.push(ms);
        if (requestedMs.length === 1) {
          woken.wake();
          return;
        }
        await pause(ms, signal ?? new AbortController().signal);
      },
    },
  );
  // First wait is woken early: next wait must stay at 5_000 ms (not double).
  await pauses.wait({ for: "hub", reason: "hub-unreachable" }, "growing");
  const second = pauses.wait(
    { for: "hub", reason: "hub-unreachable" },
    "growing",
  );
  stop.abort("work-stopped");
  await expect(second).rejects.toBeInstanceOf(Interrupted);
  expect(requestedMs).toEqual([5_000, 5_000]);
});

test("publisher wakes immediately when a lease obstacle clears instead of sleeping RETRY_MS", async () => {
  await using host = publisherScratch();
  let blocked: "hub" | undefined = "hub";
  const waits: string[] = [];
  const woken = openWake();
  const waited = Promise.withResolvers<void>();
  const publisher = createPublisher({
    instanceId: "instance",
    directory: host.state,
    settings: host.settings({ approval: false }),
    effects: host.effects,
    report: async (result) => {
      host.reports.push(result);
    },
    now: () => clock.now(),
    sleep: (ms, signal = new AbortController().signal) => pause(ms, signal),
    waits: (_attempt, cause) => {
      waits.push(cause.for);
      waited.resolve();
    },
  });
  const request = {
    ...host.request(host.propose(host.patch())),
    obstacle: () => blocked,
    wake: woken.signal,
  };
  const startedAt = performance.now();
  const done = publisher.publish(request);
  await waited.promise;
  expect(waits).toEqual(["hub"]);
  blocked = undefined;
  woken.wake();
  const ended = await done;
  const elapsedMs = performance.now() - startedAt;
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(elapsedMs).toBeLessThan(1_500);
});

test("publisher wakes immediately when a dashboard approval arrives instead of sleeping RETRY_MS", async () => {
  await using host = publisherScratch();
  let decision: WorkPublicationApprovedEvent | undefined;
  const woken = openWake();
  const waitingApproval = Promise.withResolvers<void>();
  const publisher = createPublisher({
    instanceId: "instance",
    directory: host.state,
    settings: host.settings({ approval: true, dashboardApproval: true }),
    effects: host.effects,
    report: async (result) => {
      host.reports.push(result);
    },
    dashboardDecision: () => decision,
    now: () => clock.now(),
    sleep: (ms, signal = new AbortController().signal) => pause(ms, signal),
    waits: (_attempt, cause) => {
      if (cause.for === "approval") waitingApproval.resolve();
    },
  });
  const request = {
    ...host.request(host.propose(host.patch())),
    wake: woken.signal,
  };
  const startedAt = performance.now();
  const done = publisher.publish(request);
  await waitingApproval.promise;
  const prepared = openPublications(host.state)
    .of("instance", request.claim)
    .prepared();
  assert(prepared?.preview);
  decision = {
    kind: "work.publication.approved",
    v: 1,
    id: "decision-1",
    payload: {
      workId: request.claim.workId,
      attempt: request.claim.attempt,
      approvalId: prepared.id,
      digest: prepared.preview.digest,
      expiresAtMs: clock.now() + 60_000,
    },
  };
  woken.wake();
  const ended = await done;
  const elapsedMs = performance.now() - startedAt;
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(elapsedMs).toBeLessThan(1_500);
});
