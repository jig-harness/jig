// Scope: a pull request whose repair round is held back, what its row and its
// card say, and how a round or a request for one more comes and ends.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import { workRows } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  BASE_1,
  checkNode,
  HEAD,
  MINUTE,
  openThread,
  REPO,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import { type Fixture, runner } from "./hub-storage-recovery-fixture.ts";

export type On = Awaited<ReturnType<typeof setupPull>>;
export type Read = Parameters<On["ingest"]>;
export const HOUR = 60 * MINUTE;
/** The Hub reads the pull request again before the last read lapses. */
export const BETWEEN = 100_000;
export const CLEAN = { comparedBase: BASE_1 };
export const TO_ANSWER = { ...CLEAN, threads: [openThread()] };
/** GitHub found a conflict with a base commit that is no longer the newest. */
export const OLDER_CONFLICT = { mergeable: "CONFLICTING" } as const;
export const UNKNOWN = { ...TO_ANSWER, mergeable: null };
export const RED = { ...CLEAN, checks: [checkNode("FAILURE")] };
export const head = (index: number) => `${index}`.repeat(40);
export const minuteOf = (atMs: number) =>
  `${Temporal.Instant.fromEpochMilliseconds(atMs).toString().slice(0, 16).replace("T", " ")} UTC`;

export const reader = (visibleHostIds: readonly string[] = []) =>
  ({
    repositories: [REPO],
    visibleHostIds,
    fleetScope: "all",
    capabilities: ["work.read"],
    grants: [{ repositories: [REPO], capabilities: ["work.read"] }],
  }) as unknown as ViewerAccess;

/** What the row of the pull request says to somebody who may see no machine. */
export function reasonOf(on: On, access = reader()): string {
  const work = on.work();
  assert(work);
  const row = workRows({
    storage: on.hub(),
    repositories: [{ repositoryId: "repository", repoId: REPO }],
  }).rowOf(work, access, on.now());
  expect(row?.reason?.length ?? 0).toBeLessThanOrEqual(256);
  return row?.reason ?? "";
}

/** What the one card about the pull request says. */
export function cardOf(on: On): string | undefined {
  const [card, ...others] = createInboxItems({
    storage: on.hub(),
    repositories: [{ repositoryId: "repository", repoId: REPO }],
  })
    .items(reader(), ["repository"], on.now())
    .items.filter(({ workId }) => workId === WORK);
  expect(others).toEqual([]);
  return card?.summary;
}

export function evidenceOf(f: Fixture): number {
  const order = f.db
    .query<{ evidence: number }, [string]>(
      "SELECT evidence_rev AS evidence FROM work_order WHERE work_id=?",
    )
    .get(WORK);
  assert(order, "expected work order");
  return Number(order.evidence);
}

/** A machine takes the round that is due. */
export async function begin(on: On) {
  expect(await on.offer()).toMatchObject(accepted);
  expect(await on.claim()).toMatchObject(accepted);
  return on.attemptCount();
}

export async function finish(
  f: Fixture,
  on: On,
  attempt: number,
  found: object = {},
) {
  expect(
    await on.hub().recordWorkResult({
      hostId: runner.hostId,
      authorityGeneration: 1,
      nowMs: on.now(),
      id: `end-${attempt}`,
      result: {
        idempotencyKey: `end-${attempt}`,
        workId: WORK,
        attempt,
        leaseId: `round-lease-${attempt}`,
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: evidenceOf(f),
        completedAtMs: on.now(),
        ...found,
      },
    }),
  ).toMatchObject(accepted);
}

export async function giveBack(
  on: On,
  attempt: number,
  reason: "source-ineligible" | "refused-before-launch",
) {
  expect(
    await on.hub().releaseLease({
      hostId: runner.hostId,
      workId: WORK,
      attempt,
      leaseId: `round-lease-${attempt}`,
      authorityGeneration: 1,
      reason,
      nowMs: on.now(),
      id: `back-${attempt}`,
    }),
  ).toMatchObject({ ok: true });
}

/** Rounds that end without a push, each of them at the next of these heads. */
export async function roundsAt(f: Fixture, on: On, heads: readonly string[]) {
  for (const at of heads) {
    on.advance(MINUTE);
    await on.ingest({ ...TO_ANSWER, head: at });
    await finish(f, on, await begin(on));
  }
  on.advance(MINUTE);
}

export const control = async (on: On, action: "hold" | "stop") =>
  expect(
    await on.hub().recordWorkControl({
      requestId: `${action}-7`,
      target: WORK,
      action,
      actor: "owner",
      revision: 1,
    }),
  ).toMatchObject({ ok: true });

/** The Hub reads the pull request again and again for this long. */
export async function readFor(on: On, ms: number, ...read: Read) {
  for (let left = ms; left > 0; left -= BETWEEN) {
    on.advance(Math.min(left, BETWEEN));
    await on.ingest(...read);
  }
}

export const releaseAll = (f: Fixture) =>
  f.db
    .query(
      "UPDATE control_request SET disposition='superseded' WHERE action IN ('hold','stop')",
    )
    .run();

/** A person asks for one more round, as the button on the card does. */
export async function askOneMore(on: On, key = "one") {
  const named = on.work()?.repair?.oneMoreRound;
  assert(named, "expected the offer of one more round");
  await on.hub().decideViewerWork(`ask-${key}`, (rows) => ({
    value: rows.record({
      action: "retry",
      principalId: "owner",
      principalKind: "human",
      key,
      payloadDigest: key,
      requestId: key,
      requestRevision: 1,
      workId: WORK,
      repoId: REPO,
      attempt: on.attemptCount(),
      arguments: { expectedInboxId: named },
      reason: null,
      outcome: {},
    }),
    keep: true,
  }));
  return minuteOf(on.now());
}

/** A pull request whose rounds stopped, and the request for one more. */
export async function asked(f: Fixture) {
  const on = await setupPull(f, CLEAN);
  await roundsAt(f, on, [HEAD, HEAD]);
  await on.ingest(TO_ANSWER);
  on.advance(MINUTE);
  const place = on.hub().feedPosition(on.now());
  const at = await askOneMore(on);
  // Another page of another person learns of it at once.
  expect(
    on.hub().feedChanges(place, on.now(), ["repository"])?.work.has(WORK),
  ).toBe(true);
  const says = (words: string) =>
    expect(reasonOf(on)).toContain(
      `One more round, asked for at ${at}, ${words}.`,
    );
  says("waits until Jig has read the pull request from GitHub again");
  on.advance(1000);
  return { on, says };
}
