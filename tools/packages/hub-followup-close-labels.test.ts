// Scope: Hub-side effect.reserve authorization of GitHub label removals on
// follow-up state-transition effects against the current managed-branch policy.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { hubEffects } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { claimOf } from "../../packages/dispatcher/src/host/publication.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { recordProposal, signerOf } from "./hub-effects-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { baseAnswer, list, PULL, success } from "./hub-read-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";
import { followupRequest, published } from "./publisher-rounds-fixture.ts";
import { merged, openTakeover, show } from "./hub-takeover-fixture.ts";

const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};

const PICKUP = "state:in-review";
/** The pickup label is a workflow state label too, and so are two hold labels. */
const OVERLAPPING = `issue_tracker:
  states:
    in_progress: "state:in-progress"
    in_review: "state:in-review"
    blocked: "jig:hold"
    triage: "ci:hold"
`;
type Takeover = Awaited<ReturnType<typeof openTakeover>>;

/** A Hub whose host claimed the follow-up of a merge that closes #12, and what
 * the Hub answers to that host's closes. `policy` is the managed branch's, and
 * `asks` what the host says in its feed beside taking over pull requests. */
async function claimedFollowup(
  on: Takeover,
  policy: { text: string },
  asks: { readonly followupPickupLabel?: true } = { followupPickupLabel: true },
) {
  on.reads.answer("JigBase", () => {
    const base = baseAnswer();
    assert(base.kind === "success");
    const repo = (base.value.data as { repository: Record<string, unknown> })
      .repository;
    return success({
      repository: {
        ...repo,
        priorityPolicy: { isTruncated: false, text: policy.text },
      },
    });
  });

  // Take over a PR closing #12, merge it, offer and claim its follow-up.
  const partition = repoPartition("github.com", "1001");
  expect((await on.store().addPartition(partition)).ok).toBe(true);
  show(on.reads, { more: CLOSES });
  const taken = await on.takeOver();
  expect(taken).toMatchObject({
    recorded: true,
    issue: "issue:github.com:1001:12",
    workId: "pull:github.com:1001:7",
  });
  show(on.reads, { more: { ...CLOSES, ...merged } });
  await on.reads.refresher.refresh({
    partition,
    target: PULL.target,
  });
  // The Hub's own loop makes the offer, from its configured source.
  const loop = startFollowups({
    storage: on.store(),
    clock: {
      wallMs: on.scratch.clock.now,
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    random: randomBytes,
    source: on.source,
    inTurn: on.inTurn,
    onDefect: () => {
      throw new Error("a defect");
    },
  });
  const offer = await eventually("the follow-up offer", async () => {
    const { events } = await on.feed.poll(null, {
      takenOverPulls: true,
      ...asks,
    });
    return events
      .flatMap((event) => (event.kind === "work.offered" ? [event] : []))
      .find(({ payload }) => payload.workId === taken.workId)?.payload;
  });
  await loop?.[Symbol.asyncDispose]();
  const state = openEnrollmentState(
    join(on.scratch.directory, "host"),
    on.hub.pin.instanceId,
  );
  const enrollment = state.current();
  const host = hostHub(state, on.scratch.clock);
  const lease = await host.claim({
    idempotencyKey: `claim-${offer.offerId}`,
    offerId: offer.offerId,
    workId: offer.workId,
    expectedEvidenceRevision: offer.evidenceRevision,
    evaluationGeneration: offer.evaluationGeneration,
    grantRevision: offer.grantRevision,
  });
  recordProposal(on.hub, lease);

  const client = createHubClient(
    enrollment,
    { now: on.scratch.clock.now },
    enrollment.recoveryEpoch,
  );
  const signer = signerOf(enrollment);
  const effects = hubEffects(client, () => signer);

  let step = 0;
  const reserveClose = async (removeLabels?: readonly string[]) => {
    const idempotencyKey = `close-key-${++step}`;
    const target = {
      sourceInstanceId: "github.com",
      itemId: "12",
      action: "state-transition" as const,
      targetState: "closed",
      ...(removeLabels ? { removeLabels: [...removeLabels] } : {}),
      bodyDigest: digestOf(
        removeLabels?.length
          ? JSON.stringify(["closed", removeLabels])
          : "closed",
      ),
      bindingAuthorityGeneration: 1,
    };
    const core = {
      workId: lease.workId,
      attempt: lease.attempt,
      effectKind: "tracker.write" as const,
      target,
    };
    try {
      const reserved = await effects.reserve({
        ...core,
        idempotencyKey,
        leaseId: lease.leaseId,
        grantRevision: lease.grantRevision,
        expectedEvidenceRevision: lease.evidenceRevision,
        effectDigest: effectDigest(core),
      });
      return {
        ok: true as const,
        reservationId: reserved.reservationId,
        idempotencyKey,
      };
    } catch (error) {
      return {
        ok: false as const,
        code: (error as { code?: string }).code,
      };
    }
  };

  const abandon = (reservationId: string) =>
    effects.abandon({
      idempotencyKey: `close-key-${step}`,
      reservationId,
      workId: lease.workId,
      attempt: lease.attempt,
      reason: "superseded-before-consume",
    });
  return { offer, lease, reserveClose, abandon };
}

test("Hub effect.reserve binds GitHub close removeLabels to the current managed-branch policy and keeps hold labels out", async () => {
  await using on = await openTakeover({
    forgeId: "github.com",
    pickupLabel: PICKUP,
  });
  const policy = { text: OVERLAPPING };
  const { reserveClose, abandon } = await claimedFollowup(on, policy);

  // Hold labels (default), pickupLabel, arbitrary labels, and partial subsets
  // are refused at the Hub boundary.
  for (const forbidden of [
    ["Backlog", "state:in-progress", "Ops Pending", "jig:hold"],
    ["Backlog", "state:in-progress", "Ops Pending", "ci:hold"],
    ["Backlog", "state:in-progress", "Ops Pending", "state:in-review"],
    ["Backlog", "state:in-progress", "Ops Pending", "area:security"],
    ["state:in-progress"],
  ]) {
    expect(await reserveClose(forbidden)).toEqual({
      ok: false,
      code: "effect-forbidden",
    });
  }

  // Exact policy set (with hold and pickup labels excluded) is admitted.
  const admitted = await reserveClose([
    "Backlog",
    "state:in-progress",
    "Ops Pending",
  ]);
  expect(admitted.ok).toBe(true);
  assert(admitted.ok);
  await abandon(admitted.reservationId);

  // After the managed branch configures a custom hold label, the old set is
  // refused and the new policy set (excluding the custom hold label) is admitted.
  policy.text = `issue_tracker:
  states:
    in_progress: "state:doing"
    ops_pending: "ops:hold"
ci:
  hold_label: "ops:hold"
`;
  expect(
    await reserveClose(["Backlog", "state:in-progress", "Ops Pending"]),
  ).toEqual({
    ok: false,
    code: "effect-forbidden",
  });
  expect(
    await reserveClose([
      "Triage",
      "Backlog",
      "state:doing",
      "In Review",
      "ops:hold",
    ]),
  ).toEqual({
    ok: false,
    code: "effect-forbidden",
  });
  const updated = await reserveClose([
    "Triage",
    "Backlog",
    "state:doing",
    "In Review",
  ]);
  expect(updated.ok).toBe(true);
  assert(updated.ok);
  await abandon(updated.reservationId);

  // Switching to GitHub Projects mode forbids removing labels while still
  // allowing a plain close without label removals.
  policy.text = `issue_tracker:
  github:
    states_from: project
    project: https://github.com/orgs/example-owner/projects/1
`;
  expect(
    await reserveClose(["Triage", "Backlog", "state:doing", "In Review"]),
  ).toEqual({
    ok: false,
    code: "effect-forbidden",
  });
  const projectClose = await reserveClose();
  expect(projectClose.ok).toBe(true);
  assert(projectClose.ok);
  await abandon(projectClose.reservationId);

  // Invalid managed-branch policy fails closed for label removals.
  policy.text = "ci: { hold_label: 123 }\n";
  expect(
    await reserveClose(["Triage", "Backlog", "state:doing", "In Review"]),
  ).toEqual({
    ok: false,
    code: "effect-forbidden",
  });
});

test("the Hub names its pickup label in a follow-up only to a host that reads it", async () => {
  for (const asks of [{ followupPickupLabel: true as const }, {}]) {
    await using on = await openTakeover({
      forgeId: "github.com",
      pickupLabel: PICKUP,
    });
    const { offer, lease } = await claimedFollowup(
      on,
      { text: OVERLAPPING },
      asks,
    );
    const { target } = offer;
    assert(target.targetKind === "followup");
    // An older host refuses the whole batch over a field it does not know.
    expect(target.pickupLabel).toBe(
      asks.followupPickupLabel ? PICKUP : undefined,
    );
    expect("pickupLabel" in target).toBe(asks.followupPickupLabel === true);
    expect(target).toMatchObject({ prNumber: 7, takenOver: true });
    expect(target.clearStateLabels).toBe(asks.followupPickupLabel);
    const {
      clearStateLabels: _cleanup,
      pickupLabel: _label,
      ...compatibleTarget
    } = target;
    expect(lease.target).toEqual(compatibleTarget);
  }
});

test("the publisher closes an issue at the Hub and keeps a pickup label that is also a state label", async () => {
  await using on = await openTakeover({
    forgeId: "github.com",
    pickupLabel: PICKUP,
  });
  const { offer, lease, reserveClose, abandon } = await claimedFollowup(on, {
    text: OVERLAPPING,
  });
  // What the host makes of the Hub's offer is all the publisher is told.
  const told = claimOf({ offer, grant: lease });

  for (const state of ["open", "closed"]) {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: OVERLAPPING });
    const prNumber = request.claim.followup?.prNumber;
    assert(prNumber);
    const [issue] = host.forge.issues;
    assert(issue);
    Object.assign(issue, {
      state,
      labels: ["area:tracker", "state:in-progress", PICKUP, "jig:hold"].map(
        (name) => ({ name }),
      ),
    });
    // The real Hub decides on the labels that the publisher asks to remove.
    host.effects.admit = async ({ target }) => {
      if (!("action" in target) || target.action !== "state-transition")
        return undefined;
      const answer = await reserveClose(target.removeLabels);
      if (!answer.ok) return answer.code;
      await abandon(answer.reservationId);
      return undefined;
    };
    const { clearStateLabels, pickupLabel } = told?.followup ?? {};
    const claim = {
      ...request.claim,
      followup: {
        prNumber,
        ...(pickupLabel ? { pickupLabel } : {}),
        ...(clearStateLabels ? { clearStateLabels } : {}),
      },
    };
    expect(await host.start().publish({ ...request, claim })).toMatchObject(
      published,
    );
    expect(issue.state).toBe("closed");
    expect(issue.labels?.map(({ name }) => name)).toEqual([
      "area:tracker",
      PICKUP,
      "jig:hold",
    ]);
  }
});
