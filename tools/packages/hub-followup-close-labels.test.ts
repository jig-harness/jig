// Scope: Hub-side effect.reserve authorization of GitHub label removals on
// follow-up state-transition effects against the current managed-branch policy.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { hubEffects } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { recordProposal, signerOf } from "./hub-effects-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { baseAnswer, list, PULL, success } from "./hub-read-fixture.ts";
import { merged, openTakeover, show } from "./hub-takeover-fixture.ts";

const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};

test("Hub effect.reserve binds GitHub close removeLabels to the current managed-branch policy and keeps hold labels out", async () => {
  await using on = await openTakeover({
    forgeId: "github.com",
    pickupLabel: "state:in-review",
  });
  let yamlText: string | null = `issue_tracker:
  states:
    in_progress: "state:in-progress"
    in_review: "state:in-review"
    blocked: "jig:hold"
    triage: "ci:hold"
`;
  on.reads.answer("JigBase", () => {
    const base = baseAnswer();
    assert(base.kind === "success");
    const repo = (base.value.data as { repository: Record<string, unknown> })
      .repository;
    return success({
      repository: {
        ...repo,
        priorityPolicy:
          yamlText === null ? null : { isTruncated: false, text: yamlText },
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
  expect(await on.offer("offerFollowup", taken.workId)).toMatchObject({
    ok: true,
  });
  const claimed = await on.claim(taken.workId);
  assert(typeof claimed === "object", String(claimed));

  const enrollment = openEnrollmentState(
    join(on.scratch.directory, "host"),
    on.hub.pin.instanceId,
  ).current();
  const lease = {
    ...claimed,
    grantRevision: enrollment.grantRevision,
  };
  recordProposal(on.hub, lease);

  const client = createHubClient(
    enrollment,
    { now: on.scratch.clock.now },
    enrollment.recoveryEpoch,
  );
  const signer = signerOf(enrollment);
  const effects = hubEffects(client, () => signer);

  let step = 0;
  const reserveClose = async (removeLabels?: string[]) => {
    const idempotencyKey = `close-key-${++step}`;
    const target = {
      sourceInstanceId: "github.com",
      itemId: "12",
      action: "state-transition" as const,
      targetState: "closed",
      ...(removeLabels ? { removeLabels } : {}),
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

  const abandon = (reservationId: string, key: string) =>
    effects.abandon({
      idempotencyKey: key,
      reservationId,
      workId: lease.workId,
      attempt: lease.attempt,
      reason: "superseded-before-consume",
    });

  // Exact policy set (with hold and pickup labels excluded) is admitted.
  const admitted = await reserveClose([
    "Backlog",
    "state:in-progress",
    "Ops Pending",
  ]);
  expect(admitted.ok).toBe(true);
  assert(admitted.ok);
  await abandon(admitted.reservationId, `close-key-${step}`);

  // After the managed branch configures a custom hold label, the old set is
  // refused and the new policy set (excluding the custom hold label) is admitted.
  yamlText = `issue_tracker:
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
  await abandon(updated.reservationId, `close-key-${step}`);

  // Switching to GitHub Projects mode forbids removing labels while still
  // allowing a plain close without label removals.
  yamlText = `issue_tracker:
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
  await abandon(projectClose.reservationId, `close-key-${step}`);

  // Invalid managed-branch policy fails closed for label removals.
  yamlText = "ci: { hold_label: 123 }\n";
  expect(
    await reserveClose(["Triage", "Backlog", "state:doing", "In Review"]),
  ).toEqual({
    ok: false,
    code: "effect-forbidden",
  });
});
