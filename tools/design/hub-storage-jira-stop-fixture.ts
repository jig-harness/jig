// Scope: a Hub with two projects of one Jira site, as the tests of a stopped
// project use it.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import type { JiraEvidence } from "../../packages/protocol/src/jira-claim.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  branch,
  grant,
  observation,
  trusted,
} from "./hub-storage-fixture.ts";
import {
  offerToRunner,
  open,
  type recoveryFixture,
  reservationId,
  runner,
  chainLink,
  journal,
  target,
} from "./hub-storage-recovery-fixture.ts";

export const CLOUD = "0a1b2c3d-1111-4222-8333-444455556666";
export const SITE = `jira.${CLOUD}`;
export const START = 1_000_000_000;
export const MINUTE = 60_000;
/** Far beyond every clock here. */
export const LATER = START * 1_000;
export const ELSEWHERE = { ...runner, hostId: "2".repeat(32) };
export const UNEXPLAINED = "unexplained-change" as const;
export const NOT_FOUND = { ok: false, code: "not-found" } as const;
export const SOURCE = {
  trackerInstanceId: SITE,
  targetRepository: "sample/widgets",
};

export const project = (
  trackerNamespace: string,
  trackerInstanceId = SITE,
) => ({
  kind: "tracker" as const,
  trackerInstanceId,
  trackerNamespace,
});
export const idOf = (trackerNamespace: string, site = SITE) =>
  JSON.stringify([site, trackerNamespace]);

export const marker = (id: string, atMs: number): JiraEvidence => ({
  reason: "foreign-marker",
  id,
  atMs,
});

/** A Hub with the projects 10001 and 10002 of one site, and what a test does
 * to it. `projects` are those that its configuration has. */
export async function site(
  f: ReturnType<typeof recoveryFixture>,
  projects: readonly string[] | null = ["10001", "10002"],
) {
  const clock = { nowMs: START };
  const now = () => clock.nowMs;
  let config = {
    ...f.config,
    ...(projects
      ? { jiraProjects: projects.map((name) => idOf(name)) }
      : undefined),
  };
  let hub: RecoveredHubStorage = await open({ ...f, config }, { now });
  await offerToRunner(hub, runner, LATER);
  // Another enrolled host, with a grant of its own.
  await hub.recordDirectoryGrant({
    ...grant,
    subject: ELSEWHERE.hostId,
    expiresAtMs: LATER,
  });
  await hub.applyDirectoryGrant({
    subject: ELSEWHERE.hostId,
    revision: grant.revision,
    destination: "work",
  });
  for (const name of ["10001", "10002"])
    expect(
      await hub.bindSource({
        subject: project(name),
        instanceId: "sample",
        actor: "operator",
        trackerBinding: SOURCE as never,
      }),
    ).toEqual(accepted);

  /** The offer of an issue, and its claim, as far as the Hub lets them. */
  async function start(name: string, itemId: string, at = SITE) {
    const partition = trackerPartition(at);
    expect(await hub.addPartition(partition)).toMatchObject({ ok: true });
    expect(
      await hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: {
          ...observation,
          sourceInstanceId: at,
          namespace: name,
          itemId,
          observedAtMs: now(),
        },
      }),
    ).toEqual(accepted);
    const position = hub.nextSourceInvalidation(partition);
    assert(position);
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, now())).toEqual(
      accepted,
    );
    const workId = `issue:${at}:${name}:${itemId}`;
    const offered = await hub.recordWorkOffer({
      ...runner,
      workId,
      offerId: `offer-${itemId}`,
      target: JSON.stringify([partition, JSON.stringify([name, itemId])]),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 2,
      expiresAtMs: LATER,
      targets: [
        { ...branch, ref: `refs/heads/${itemId}` },
        {
          kind: "tracker-assignment",
          sourceInstanceId: at,
          workspaceId: name,
          itemId,
        },
      ],
      inputs: [position],
    });
    return { workId, offered };
  }
  const claim = (workId: string, leaseId = `lease-${workId.split(":")[3]}`) =>
    hub.claimWork({
      ...runner,
      workId,
      offerId: `offer-${workId.split(":")[3]}`,
      leaseId,
      id: leaseId,
      idempotencyKey: leaseId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      expiresAtMs: LATER,
    });
  /** An issue whose lease the runner holds. */
  async function held(name: string, itemId: string, at = SITE) {
    const { workId, offered } = await start(name, itemId, at);
    expect(offered).toMatchObject({ ok: true });
    expect(await claim(workId)).toMatchObject({
      ok: true,
      value: { attempt: 1 },
    });
    return {
      ...runner,
      authorityGeneration: 1,
      workId,
      attempt: 1,
      leaseId: `lease-${itemId}`,
    };
  }
  const stored = (name: string) =>
    hub.storedSource(project(name), hub.fence.recoveryEpoch);
  return {
    clock,
    start,
    claim,
    held,
    stored,
    get hub() {
      return hub;
    },
    report: (
      lease: Awaited<ReturnType<typeof held>>,
      evidence: JiraEvidence,
      more: object = {},
    ) => hub.noteJiraEvidence({ ...lease, ...more, evidence }),
    confirm: () => hub.confirmSourceOwner(project("10001"), "operator"),
    /** From the next opening on the configuration has these projects. */
    configure(names: readonly string[]) {
      config = { ...config, jiraProjects: names.map((name) => idOf(name)) };
    },
    /** Whether the Hub admits the launch of this lease's attempt. */
    async launch(lease: Awaited<ReturnType<typeof held>>) {
      const { workId, attempt } = lease;
      const launch = { effectKind: "launch", workId, attempt, target } as const;
      expect(
        await hub.reserveEffect({
          ...lease,
          ...launch,
          expectedEvidenceRevision: 1,
          id: "reserve",
          idempotencyKey: "reserve",
          reservationId,
          effectDigest: effectDigest(launch),
          evidenceDeadlineAtMs: LATER,
        }),
      ).toMatchObject({ ok: true });
      const link = chainLink(1, journalGenesis(journal), "consume-pending");
      const { invocationId } = link;
      const consume = {
        ...lease,
        id: "consume",
        idempotencyKey: "consume",
        expectedEvidenceRevision: 1,
        reservationId,
        invocationId,
        journalTipSeq: link.seq,
        journalTipDigest: link.entryDigest,
        anchorExtension: [link],
      };
      return () => hub.consumeEffect(consume);
    },
    /** Whether the Hub starts nothing new in the project. */
    isStopped: (name: string) =>
      hub.jiraProjectStopped(
        `issue:${SITE}:${name}:1`,
        hub.fence.recoveryEpoch,
      ),
    async reopen(reason: "reconcile" | "restore" = "reconcile") {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      assert(fence.ok);
      hub = await open(
        { ...f, config },
        { now, reason, expectedFence: fence.value },
      );
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

/** What the store holds of the site itself. */
export const ownerRows = (f: ReturnType<typeof recoveryFixture>) =>
  f.db
    .query(
      "SELECT revision,body FROM event_record WHERE family='source-owner' ORDER BY revision",
    )
    .values()
    .map(([, body]) => {
      const row: unknown = JSON.parse(String(body));
      assert(typeof row === "object" && row);
      return row;
    });
