// Scope: shared set-up of the tests of what a person can ask for once the
// repair rounds of a pull request stopped (hub-round-requests*.test.ts): a
// pull request whose check stays red on a Hub with one host, and a person's
// requests for one more round, a stop and its release.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import type { PushRuntimeConfig } from "../../packages/hub/src/push/runtime.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import type { LeaseRelease } from "../../packages/hub/src/storage/lease.ts";
import {
  enrollmentScratch,
  ORIGIN,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  askSnapshot,
  enrollHost,
  HEAD_A,
  keepManagedPull,
  mine,
  OPEN_POLICY,
  readyPullFacts,
  takeOver,
} from "./hub-viewer-inbox-fixture.ts";
import { ask, asAlice, frame, terms } from "./hub-viewer-requests.ts";
import { makeVapid, PUBLIC_DNS } from "./hub-web-push-fixture.ts";
import {
  FORGE,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  WIDGETS,
} from "./hub-work-fixture.ts";

export const HEAD_B = "d".repeat(40);
const LIFETIME = 5 * MINUTE;
/** What the dashboard's page tells the Hub that it can show. */
export const PAGE = {
  ...asAlice,
  "x-jig-shown-occurrence": "1",
  "x-jig-attempt-decline": "1",
};
type State = "open" | "merged" | "closed";

const failing = (startedAtMs: number) => ({
  policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
  checks: [
    {
      id: "chk-1",
      kind: "CheckRun" as const,
      name: "gates",
      app: null,
      required: true,
      status: "failed" as const,
      startedAtMs,
      reviewSkipped: false,
    },
  ],
});

export async function snapshot(hub: TestHub) {
  const answer = await askSnapshot(hub, { views: ["work", "inbox"] }, PAGE);
  expect(answer.status).toBe(200);
  const { inbox, rows } =
    answer.payload as unknown as ViewerSnapshotReply["payload"];
  return {
    inbox,
    card: inbox.find(({ inboxId }) => inboxId.startsWith("round:")),
    row: rows.find(({ workId }) => workId === PULL),
  };
}

/** A pull request whose check stays red, on a Hub with one host. */
export async function redPull(
  sendRaw?: PushRuntimeConfig["sendRaw"],
  /** Serves the dashboard from this folder, built with this digest. */
  relay?: { readonly dir: string; readonly digest: string },
) {
  const scratch = enrollmentScratch();
  const asked: string[] = [];
  const hub = await openWork(scratch, {
    merge: {
      looked: (repo, pull, again) => {
        asked.push(`${repo}#${pull}${again ? " now" : ""}`);
      },
    },
    ...(relay
      ? {
          relay: loadRelay(relay.dir, relay.digest),
          dashboardOrigin: ORIGIN,
        }
      : {}),
    ...(sendRaw
      ? {
          push: {
            vapid: makeVapid(scratch.directory),
            lookup: PUBLIC_DNS,
            sendRaw,
          },
        }
      : {}),
  });
  const enrolled = await enrollHost(hub, scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const red = failing(scratch.clock.now() - 1000);

  /** Let the Hub read the pull request again. An answer may lack evidence. */
  async function read(
    state: State = "open",
    headSha = HEAD_A,
    lacking: Partial<PullReadinessFacts> = {},
  ) {
    const checks = { ...red, ...lacking };
    scratch.advance(1000);
    const atMs = scratch.clock.now();
    if (headSha === HEAD_A)
      await keepManagedPull(
        hub,
        atMs,
        7,
        "Fix flaky repair",
        "feat/flaky-repair",
        state,
        checks,
      );
    else {
      const { facts, readiness } = readyPullFacts({ headSha });
      await keepPull(hub, atMs, undefined, {
        facts,
        readiness: { ...readiness, earlierLine: {}, ...checks },
      });
    }
    const ref = sourceItemOf(PULL);
    assert(ref);
    for (;;) {
      const next = hub.hub.nextSourceInvalidation(ref.partition);
      if (!next) break;
      const applied = await hub.hub.applySourceInvalidation(next);
      assert(applied.ok, JSON.stringify(applied));
      const confirmed = await hub.hub.confirmSourceInvalidation(next, atMs);
      assert(confirmed.ok, JSON.stringify(confirmed));
    }
  }
  await read();
  await takeOver(hub, 7);

  let offers = 0;
  async function offer() {
    const offered = await hub.hub.offerRound({
      hostId: enrolled.hostId,
      boot: enrolled.boot,
      grantRevision: 1,
      workId: PULL,
      offerId: `round-offer-${offers + 1}`,
      lifetimeMs: LIFETIME,
    });
    if (offered.ok) offers += 1;
    return offered;
  }

  /** Claim the offered round, and leave it running. */
  async function claim() {
    using db = new Database(hub.config.databasePath, { readonly: true });
    const order = db
      .query<{ evidence: number; evaluation: number }, [string]>(
        "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
      )
      .get(PULL);
    assert(order);
    const nowMs = scratch.clock.now();
    const leaseId = String(offers).padStart(32, "0");
    const claimed = await hub.hub.claimWork({
      hostId: enrolled.hostId,
      boot: enrolled.boot,
      grantRevision: 1,
      nowMs,
      workId: PULL,
      expectedEvidenceRevision: order.evidence,
      evaluationGeneration: order.evaluation,
      authorityGeneration: 1,
      id: `round-claim-${offers}`,
      offerId: `round-offer-${offers}`,
      leaseId,
      expiresAtMs: nowMs + 10 * MINUTE,
    });
    expect(claimed).toMatchObject({ ok: true, changed: true });
    assert(claimed.ok && claimed.changed);
    const { attempt } = claimed.value;
    return (summary?: string) =>
      enrolled.report({
        idempotencyKey: `round-end-${attempt}`,
        workId: PULL,
        attempt,
        leaseId,
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: order.evidence,
        completedAtMs: scratch.clock.now(),
        ...(summary === undefined ? {} : { summary }),
      });
  }

  /** Give the claimed round back before its agent started. */
  async function giveBack(reason: LeaseRelease["reason"]) {
    expect(
      await hub.hub.releaseLease({
        hostId: enrolled.hostId,
        nowMs: scratch.clock.now(),
        workId: PULL,
        attempt: offers,
        leaseId: String(offers).padStart(32, "0"),
        authorityGeneration: 1,
        reason,
        id: `round-release-${offers}`,
      }),
    ).toMatchObject({ ok: true });
  }

  /** A host claims the next round, and gives it back before its agent starts. */
  async function claimAndGiveBack(reason: LeaseRelease["reason"]) {
    expect(await offer()).toMatchObject({ ok: true, changed: true });
    await claim();
    await giveBack(reason);
  }

  /** A host claims the round and finds the pull request held at its source. */
  const refuseAtSource = () => claimAndGiveBack("source-ineligible");

  return {
    scratch,
    hub,
    refuseAtSource,
    giveBack,
    claimAndGiveBack,
    /** The pull requests the Hub was asked to read. */
    asked,
    read,
    offer,
    claim,
    due: () => hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

/** The same after two rounds that left the commit as it was. */
export async function handedOff(
  summary?: string,
  relay?: Parameters<typeof redPull>[1],
) {
  const on = await redPull(undefined, relay);
  for (let round = 0; round < 2; round += 1) {
    await on.read();
    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    await (await on.claim())(summary);
  }
  await on.read();
  return on;
}

export type On = Awaited<ReturnType<typeof redPull>>;
type Shown = Awaited<ReturnType<typeof snapshot>>;

export const oneMore = (
  { hub }: Pick<On, "hub">,
  { card, row }: Shown,
  key: string,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/retry",
    headers,
    frame("work.retry", {
      workId: PULL,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: key,
      expectedInboxId: card?.occurrenceId,
    }),
  );

export const stopHere = (
  { hub }: Pick<On, "hub">,
  key: string,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/stop",
    headers,
    frame("work.stop", {
      workId: PULL,
      scope: "drive",
      reason: "No more rounds",
      idempotencyKey: key,
    }),
  );

export const release = (
  { hub }: Pick<On, "hub">,
  { row }: Shown,
  headers: Record<string, string>,
) =>
  ask(
    hub,
    "feed",
    "/feed/requests/release",
    headers,
    frame("work.release", {
      workId: PULL,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: `release-${row?.holds?.[0]?.holdId}`,
      holdId: row?.holds?.[0]?.holdId,
    }),
  );
