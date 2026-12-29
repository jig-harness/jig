import { expect, test } from "bun:test";
import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { openOffers } from "./hub-offers-fixture.ts";

const repositoryId = String(REPO_ID);

test.each([
  { name: "the first stored hold policy", unread: false },
  { name: "a hold policy that becomes readable again", unread: true },
])("$name wakes work", async ({ unread }) => {
  await using on = await openOffers();
  const storage = on.hub.hub;
  const now = on.scratch.clock.now();
  if (unread) {
    await storage.recordRepoHoldLabels(repositoryId, DEFAULT_HOLD_LABELS, now);
    await storage.recordRepoHoldLabels(repositoryId, null, now + 1);
    expect(storage.repoHoldLabels(repositoryId)).toBeNull();
  }
  const before = storage.decisions();
  let notices = 0;
  const off = storage.onDecision(() => {
    notices += 1;
  });
  try {
    expect(
      await storage.recordRepoHoldLabels(
        repositoryId,
        DEFAULT_HOLD_LABELS,
        now + 2,
      ),
    ).toEqual({ ok: true, changed: true });
    expect(storage.repoHoldLabels(repositoryId)).toEqual(DEFAULT_HOLD_LABELS);
    expect(storage.decisions()).toBe(before + 1);
    expect(notices).toBe(1);
  } finally {
    off();
  }
});

test("a fence-only write leaves the count alone while its commit is pending", async () => {
  const appended = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let holdAppend = false;
  await using on = await openOffers({
    wrapLog: (log) => ({
      ...log,
      async append(request) {
        const answer = await log.append(request);
        if (holdAppend) {
          appended.resolve();
          await finish.promise;
        }
        return answer;
      },
    }),
  });
  const storage = on.hub.hub;
  const now = on.scratch.clock.now();
  await storage.recordRepoHoldLabels(repositoryId, DEFAULT_HOLD_LABELS, now);
  const before = storage.decisions();
  const serial = () => storage.feedPosition(now).serial;
  const priorSerial = serial();
  let notices = 0;
  const off = storage.onDecision(() => {
    notices += 1;
  });
  holdAppend = true;
  const pending = storage.recordRepoHoldLabels(
    repositoryId,
    DEFAULT_HOLD_LABELS,
    now + 2,
  );
  try {
    const waiting = await Promise.race([
      appended.promise.then(() => true),
      pending.then(() => false),
    ]);
    expect(waiting).toBe(true);
    expect(serial()).toBe(priorSerial);
    expect(storage.decisions()).toBe(before);
    expect(notices).toBe(0);
  } finally {
    holdAppend = false;
    finish.resolve();
    try {
      expect(await pending).toEqual({ ok: true, changed: true });
    } finally {
      off();
    }
  }
  expect(serial()).toBe(priorSerial + 1);
  expect(storage.decisions()).toBe(before);
  expect(notices).toBe(0);
  expect(
    await storage.recordRepoHoldLabels(repositoryId, null, now + 1),
  ).toEqual({ ok: true, changed: false });
});
