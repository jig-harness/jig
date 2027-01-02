import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LiveViewer } from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import { browser } from "../../packages/app/src/__tests__/binding.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { pause } from "../../packages/dispatcher/src/host/lease.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { hubEffects } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import { effectLedger } from "../../packages/dispatcher/src/effects/ledger.ts";
import { createPublisher } from "../../packages/dispatcher/src/publisher/publish.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import {
  isHostBatchReply,
  isLeaseRenewReply,
  type PublicationDecideRequest,
  type WorkPublicationApprovedEvent,
} from "../../packages/protocol/src/contract/entry.ts";
import { publicationPreviewBytes } from "../../packages/protocol/src/publication-preview.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";
import { ask, bearer, frame, terms } from "./hub-viewer-requests.ts";
import { openForge } from "./first-run-forge.ts";
import { BRANCH, publisherScratch, REPO, TOKEN } from "./publisher-fixture.ts";

const COMPUTER = "Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/150.0";
const PHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile Safari/605.1";

async function openWorld() {
  const scratch = enrollmentScratch();
  const verified: string[] = [];
  const hub = await openHub(scratch, "hub", {
    repositories,
    dashboardApprovalHosts: verified,
  });
  const host = await claimedWork(hub, scratch, `refs/heads/${BRANCH}`);
  const enrollment = hub.hub.enrollments()[0];
  assert(enrollment);
  verified.push(enrollment.hostId);
  await hub.admin.allowViewer(terms);
  const unix = join(scratch.directory, "front.sock");
  const front = createFront({
    hubUrl: hub.listeners.feed.origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((ready) => front.listen(unix, ready));
  let origin = ORIGIN;
  let agent = COMPUTER;
  const viewer = new LiveViewer(
    new ViewerProtocol(browser, (wire, headers, signal) => {
      headers.set("Origin", origin);
      headers.set("X-Forwarded-Host", new URL(ORIGIN).host);
      headers.set("Tailscale-User-Login", "alice@example.com");
      headers.set("X-Forwarded-For", "192.0.2.7");
      headers.set("User-Agent", agent);
      return fetch(`http://localhost${wire.path}`, {
        unix,
        method: wire.method,
        headers,
        signal,
        ...(wire.body === undefined ? {} : { body: wire.body }),
      });
    }),
  );
  viewer.setActive(true);
  await eventually("viewer live", () => viewer.state.phase === "live");
  const signal = new AbortController().signal;
  return {
    scratch,
    hub,
    host,
    enrollment,
    verified,
    desktop: (desktop: boolean) => {
      agent = desktop ? COMPUTER : PHONE;
    },
    sameOrigin: (same: boolean) => {
      origin = same ? ORIGIN : "https://other.example.test";
    },
    waitForViewer: () =>
      eventually(
        "viewer reauthenticated",
        () =>
          viewer.state.phase === "live" && viewer.state.authority?.csrfToken,
      ),
    show: () => viewer.publication(WORK, signal),
    decide: (payload: PublicationDecideRequest["payload"]) =>
      viewer.change("work.publication.decide", payload, signal),
    async approvals(
      cursor: string | null,
      enabled = true,
      signer = host.signer,
    ) {
      const message = {
        kind: "host.feed",
        v: 1,
        id: crypto.randomUUID(),
        payload: {
          cursor,
          waitMs: 0,
          ...(enabled ? { publicationEvents: true } : {}),
        },
      };
      return (
        await host.client.signed(
          "/v1/feed",
          message,
          signer(),
          isHostBatchReply,
        )
      ).payload;
    },
    async [Symbol.asyncDispose]() {
      viewer.dispose();
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("Work accepts a phone decision and the signed host feed leads to one exact push and draft", async () => {
  await using world = await openWorld();
  await using scratch = publisherScratch();
  const baseBranch = "hub-1.0";
  scratch.remote.git("push", "origin", `HEAD:refs/heads/${baseBranch}`);
  const { host, enrollment } = world;
  const reported = Promise.withResolvers<void>();
  const wake = Promise.withResolvers<void>();
  const journal = openEffectJournal(
    join(scratch.state, "effects.sqlite"),
    join(scratch.state, "guard", "spent"),
    {
      instanceId: "hub",
      hostId: enrollment.hostId,
    },
  );
  let event: WorkPublicationApprovedEvent | undefined;
  let racing: PublicationDecideRequest["payload"] | undefined;
  const api = hubEffects(host.client, host.signer);
  const effects = effectLedger({
    journal,
    hub: {
      ...api,
      async consume(request) {
        const approval = racing;
        racing = undefined;
        if (!approval) return api.consume(request);
        await world.decide({
          ...approval,
          action: "withdraw",
          idempotencyKey: "withdraw-in-flight",
        });
        try {
          return await api.consume(request);
        } finally {
          expect(scratch.remote.branches()).toEqual([baseBranch, "main"]);
          const fresh = await world.decide({
            ...approval,
            idempotencyKey: "fresh-decision",
          });
          const [next] = (await world.approvals(null)).events;
          assert(
            next?.kind === "work.publication.approved" &&
              next.id === fresh.requestId,
          );
          event = next;
        }
      },
    },
    identity: host.signer,
    now: world.scratch.clock.now,
    observe: async () => undefined,
  });
  const report = hubResults(host.client, host.signer);
  const publisher = createPublisher({
    instanceId: "hub",
    directory: join(scratch.state, "publisher"),
    settings: scratch.settings({ dashboardApproval: true }),
    effects,
    now: world.scratch.clock.now,
    sleep: () => wake.promise,
    dashboardDecision: () => event,
    async report(result) {
      await report(result);
      if (result.resultKind === "proposal") reported.resolve();
    },
  });
  const request = scratch.request(scratch.propose(scratch.patch()));
  const publish = publisher.publish({
    ...request,
    claim: { ...request.claim, baseBranch },
  });
  try {
    await Promise.race([
      reported.promise,
      publish.then(() => {
        throw new Error("Publisher ended before showing a proposal");
      }),
    ]);
    const shown = await world.show();
    const { preview } = shown;
    assert(preview);
    expect(preview).toMatchObject({
      title: "Say two",
      body: "It says two now.",
      files: ["README.md"],
      protectedFiles: ["README.md"],
    });
    expect(preview).not.toHaveProperty("diff");
    expect(scratch.remote.branches()).toEqual([baseBranch, "main"]);
    const approval = {
      workId: WORK,
      attempt: 1,
      digest: preview.digest,
      action: "approve",
      idempotencyKey: "approve",
      protectedFilesRead: true,
    } as const;

    world.sameOrigin(false);
    await expect(world.decide(approval)).rejects.toMatchObject({
      code: "csrf-failed",
    });
    world.sameOrigin(true);
    await world.waitForViewer();
    world.desktop(false);
    expect(await world.show()).toMatchObject({ canApprove: true });
    await expect(
      world.decide({ ...approval, protectedFilesRead: false }),
    ).rejects.toMatchObject({ code: "effect-forbidden" });
    await expect(
      world.decide({ ...approval, digest: digestOf("old result") }),
    ).rejects.toMatchObject({ code: "stale-revision" });

    // A disconnected publisher can renew a proposal after the lease's old deadline.
    world.scratch.advance(300_001);
    const [first, repeated] = await Promise.all([
      world.decide(approval),
      world.decide(approval),
    ]);
    expect(first.requestId).toBe(repeated.requestId);
    expect(await world.show()).toMatchObject({
      canApprove: false,
      canWithdraw: true,
      decision: { state: "approved" },
    });
    expect((await world.approvals(null, false)).events).toEqual([]);

    const batch = await world.approvals(null);
    expect(batch.events).toHaveLength(1);
    expect((await world.approvals(batch.cursor)).events).toEqual([]);
    const [received] = batch.events;
    assert(received?.kind === "work.publication.approved");
    event = received;
    const renew = {
      kind: "lease.renew",
      v: 1,
      id: crypto.randomUUID(),
      payload: { leases: [{ leaseId: LEASE, workId: WORK, attempt: 1 }] },
    };
    const renewed = await host.client.signed(
      "/v1/lease/renew",
      renew,
      host.signer(),
      isLeaseRenewReply,
    );
    expect(renewed.payload.results).toMatchObject([{ status: "renewed" }]);
    racing = approval;
    wake.resolve();
    expect(await publish).toEqual({ state: "published", pullRequest: 41 });
    expect(scratch.remote.show("rev-parse", BRANCH)).toBe(preview.commit);
    expect(scratch.forge.pulls).toMatchObject([
      { title: preview.title, draft: true, base: baseBranch },
    ]);
    const pull = scratch.forge.pulls[0];
    const marks =
      /\n\n<!-- jig:publication [a-f0-9]{32} -->\n<!-- jig:hub [\w.-]+ -->$/;
    expect(pull?.body).toMatch(marks);
    expect(pull?.body.replace(marks, "")).toBe(preview.body);
    expect(await world.show()).toMatchObject({
      canApprove: false,
      canWithdraw: false,
      decision: { state: "approved" },
    });
    await expect(
      world.decide({ ...approval, idempotencyKey: "late" }),
    ).rejects.toMatchObject({ code: "stale-revision" });
    expect(scratch.forge.pulls).toHaveLength(1);
  } finally {
    scratch.stop.abort();
    wake.resolve();
    await publish.catch(() => undefined);
  }
}, 60_000);

test("withdrawal, expiry, an unverified host and replacement leave no usable approval event", async () => {
  await using world = await openWorld();
  const content = {
    commit: "a".repeat(40),
    title: "Initial result",
    body: "The result",
    files: ["README.md"],
    protectedFiles: [],
    diff: "+line",
  };
  async function report(body: string) {
    const preview = { ...content, body };
    const digest = digestOf(publicationPreviewBytes(preview));
    await world.host.report(
      {
        resultKind: "proposal",
        outcome: "proposed",
        idempotencyKey: `proposal-${body}`,
        approvalId: "f".repeat(24),
        patchDigest: digestOf("patch"),
        publicationPreview: { ...preview, digest },
      },
      crypto.randomUUID(),
    );
    return {
      workId: WORK,
      attempt: 1,
      digest,
      action: "approve",
      idempotencyKey: crypto.randomUUID(),
    } as const;
  }
  const first = await report("original");
  const current = await report("replacement");
  const token = await world.hub.admin.issueToken({
    viewer: terms.viewer,
    tokenClass: "human-cli",
    label: "Test",
    lifetimeMs: 60_000,
  });
  const denied = await ask(
    world.hub,
    "feed",
    "/feed/work/publication/decide",
    bearer(token.token),
    frame("work.publication.decide", current),
  );
  expect(denied.status).toBe(403);
  await expect(world.decide(first)).rejects.toMatchObject({
    code: "stale-revision",
  });
  world.verified.push("another-host");
  const verified = world.verified.shift();
  assert(verified);
  await expect(world.decide(current)).rejects.toMatchObject({
    code: "effect-forbidden",
  });
  world.verified.push(verified);
  const approved = await world.decide(current);
  const api = hubEffects(world.host.client, world.host.signer);
  const effects = effectLedger({
    journal: openEffectJournal(
      join(world.scratch.directory, "effects.sqlite"),
      join(world.scratch.directory, "spent"),
      {
        instanceId: "hub",
        hostId: world.enrollment.hostId,
      },
    ),
    hub: {
      ...api,
      async consume(request) {
        world.verified.splice(world.verified.indexOf(verified), 1);
        await expect(api.consume(request)).rejects.toMatchObject({
          code: "proposal-mismatch",
        });
        expect((await world.approvals(null)).events).toEqual([]);
        expect(await world.show()).toMatchObject({
          preview: { digest: current.digest },
          canApprove: false,
          canWithdraw: true,
        });
        await world.decide({
          ...current,
          idempotencyKey: "withdraw",
          action: "withdraw",
        });
        world.verified.push(verified);
        return api.consume(request);
      },
    },
    identity: world.host.signer,
    now: world.scratch.clock.now,
    observe: async () => undefined,
  });
  const refusal = await effects.perform(
    {
      workId: WORK,
      attempt: 1,
      leaseId: LEASE,
      grantRevision: 1,
      evidenceRevision: 1,
    },
    {
      effectKind: "git.push",
      target: {
        repo: "sample/widgets",
        branch: BRANCH,
        expectedHeadSha: null,
        expectedNewHeadSha: content.commit,
        patchDigest: digestOf("patch"),
        publicationDecisionId: approved.requestId,
        bindingAuthorityGeneration: 1,
      },
    },
    async () => {
      throw new Error("The withdrawn push was handed over");
    },
  );
  expect(refusal).toMatchObject({
    state: "not-started",
    code: "proposal-mismatch",
  });
  expect((await world.approvals(null)).events).toEqual([]);
  expect(await world.show()).toMatchObject({
    canApprove: true,
    decision: { state: "withdrawn" },
  });
  expect(
    world.hub.hub.workItem(WORK, ["12345"])?.attempt?.publication?.state,
  ).toBe("waiting");
  await world.decide({ ...current, idempotencyKey: "approve-again" });
  world.scratch.advance(3_600_001);
  expect((await world.approvals(null)).events).toEqual([]);
  expect(await world.show()).toMatchObject({
    canApprove: true,
    decision: { state: "expired" },
  });
  await world.decide({ ...current, idempotencyKey: "before-revoke" });
  expect(
    world.hub.hub.workItem(WORK, ["12345"])?.attempt?.publication,
  ).toHaveProperty("approvedBy");
  await world.hub.admin.revokeViewer({
    viewer: terms.viewer,
    actor: terms.actor,
  });
  expect(
    world.hub.hub.workItem(WORK, ["12345"])?.attempt?.publication,
  ).not.toHaveProperty("approvedBy");
});

test("the host's next process hears the approval of a result that the last one left", async () => {
  await using world = await openWorld();
  const preview = {
    commit: "a".repeat(40),
    title: "The result",
    body: "The body",
    files: ["README.md"],
    protectedFiles: [],
    diff: "+line",
  };
  const digest = digestOf(publicationPreviewBytes(preview));
  await world.host.report(
    {
      resultKind: "proposal",
      outcome: "proposed",
      idempotencyKey: "proposal",
      approvalId: "f".repeat(24),
      patchDigest: digestOf("patch"),
      publicationPreview: { ...preview, digest },
    },
    crypto.randomUUID(),
  );
  const host = openHost(world.scratch, world.hub);
  await host.restart();
  const next = host.state.current();
  const signer = () => ({ ...next, key: createPrivateKey(next.privateKey) });
  const { requestId } = await world.decide({
    workId: WORK,
    attempt: 1,
    digest,
    action: "approve",
    idempotencyKey: "approve",
  });
  expect((await world.approvals(null, true, signer)).events).toMatchObject([
    { kind: "work.publication.approved", id: requestId, payload: { digest } },
  ]);
});

test("the active publisher wakes only for its own live approval, waits on a hold, and publishes once", async () => {
  await using world = await openWorld();
  await using scratch = publisherScratch();
  const forge = openForge(join(scratch.root, "http-forge"), REPO, TOKEN);
  using _closeForge = { [Symbol.dispose]: forge.stop };
  const state = join(world.scratch.directory, "host");
  const config = parseHostConfig({
    instance: "hub",
    state,
    harness: {
      program: "/usr/bin/true",
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"b".repeat(64)}`,
    },
    repositories: { [REPO]: forge.clone },
    execution: { model: "claude-opus-5-5", procedure: "do-item", minutes: 1 },
    git: "/usr/bin/git",
    gh: "/usr/bin/true",
  });
  writeFileSync(
    config.publisherFile,
    JSON.stringify({
      repositories: [REPO],
      tokenFile: scratch.tokenFile,
      dashboardApproval: true,
      server: forge.server,
      committer: { name: "Jig", email: "jig@example.test" },
    }),
    { mode: 0o600 },
  );

  const { clock } = world.scratch;
  const hub = hostHub(openEnrollmentState(state, "hub"), clock);
  const approvalPauses: AbortSignal[] = [];
  let waitsFor = "";
  let approvalId = "";
  const delivered = Promise.withResolvers<void>();
  let received: WorkPublicationApprovedEvent | undefined;
  const feed: typeof hub.feed = async (cursor, signal) => {
    if (received) delivered.resolve();
    const batch = await hub.feed(cursor, signal);
    received ??= batch.events.find(
      (event) => event.kind === "work.publication.approved",
    );
    return batch;
  };
  const onHold = Promise.withResolvers<void>();
  const leaseWake = new AbortController();
  const stop = new AbortController();
  let held = false;
  const effects = hostEffects(
    config,
    world.enrollment.hostId,
    hub,
    clock,
    (event, details = {}) => {
      if (event !== "waiting") return;
      waitsFor = String(Reflect.get(details, "for"));
      if (waitsFor === "release") onHold.resolve();
      if (waitsFor === "approval")
        approvalId = String(Reflect.get(details, "reason")).slice(
          "approve ".length,
        );
    },
    (_ms, signal = stop.signal) => {
      if (waitsFor === "approval") approvalPauses.push(signal);
      return pause(60_000, signal);
    },
  );
  const loop = runHost(
    {
      ...effects,
      hub: { ...hub, feed },
      config,
      clock,
      log: () => undefined,
      slots: openSlots(join(state, "attempts"), join(state, "attempt.json")),
      takeOver: async () => undefined,
    },
    stop.signal,
  );
  const target = {
    targetKind: "pickup",
    itemId: WORK,
    baseSha: forge.baseSha,
  } as const;
  const atMs = clock.now();
  const offer = {
    offerId: "a".repeat(32),
    workId: WORK,
    repo: REPO,
    actionKind: "pickup",
    target,
    streamSeq: 1,
    evidenceRevision: 1,
    evaluationGeneration: 1,
    grantRevision: 1,
    offerExpiresAtMs: atMs + 60_000,
  } as const;
  const publication = effects.finish({
    offer,
    grant: {
      ...offer,
      instanceId: "hub",
      hostId: world.enrollment.hostId,
      incarnation: hub.self().incarnation,
      attempt: 1,
      leaseId: LEASE,
      authorityGeneration: 1,
      serverTimeMs: atMs,
      leaseExpiresAtMs: atMs + 300_000,
      endsAtMs: atMs + 300_000,
    },
    answer: {
      kind: "proposed",
      proposal: scratch.propose(forge.patchOf("Approved from the feed.\n")),
    },
    files: scratch.files,
    signal: stop.signal,
    obstacle: () => (held ? "hold" : undefined),
    recheck: () => undefined,
    leaseWake: () => leaseWake.signal,
  });

  try {
    await eventually("approval awaited", () => approvalPauses.length === 1);
    const { preview } = await world.show();
    assert(preview);
    const approval = {
      workId: WORK,
      attempt: 1,
      approvalId,
      digest: preview.digest,
      expiresAtMs: atMs + 60_000,
    };
    for (const other of [
      { attempt: 2 },
      { workId: "issue:github.com:999:7" },
      { approvalId: "f".repeat(32) },
      { digest: digestOf("another result") },
      { expiresAtMs: atMs },
    ])
      effects.publicationApproved?.({
        kind: "work.publication.approved",
        v: 1,
        id: crypto.randomUUID(),
        payload: { ...approval, ...other },
      });
    expect(approvalPauses[0]?.aborted).toBe(false);

    const decide = (action: "approve" | "withdraw", idempotencyKey: string) =>
      world.decide({
        workId: WORK,
        attempt: 1,
        digest: preview.digest,
        action,
        idempotencyKey,
        protectedFilesRead: true,
      });
    held = true;
    await decide("approve", "approve-over-active-feed");
    await delivered.promise;
    expect(approvalPauses[0]?.aborted).toBe(true);
    await onHold.promise;
    expect(forge.pushes).toBe(0);
    expect(forge.pulls).toHaveLength(0);

    // Taken back between the wake and the write: the publisher asks again, and
    // the old approval wakes it no more.
    await decide("withdraw", "withdraw-while-held");
    held = false;
    leaseWake.abort();
    await eventually("asked again", () => approvalPauses.length === 2);
    assert(received);
    effects.publicationApproved?.(received);
    expect(approvalPauses[1]?.aborted).toBe(false);
    expect(forge.pushes).toBe(0);

    await decide("approve", "approve-again");
    await publication;
    expect(forge.pushes).toBe(1);
    expect(forge.pulls).toMatchObject([{ draft: true, head: BRANCH }]);
  } finally {
    stop.abort();
    await Promise.all([loop, publication]);
  }
}, 60_000);
