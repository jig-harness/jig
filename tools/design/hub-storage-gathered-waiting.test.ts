// Decisions that wait for the writer at the same time cost the disk one flush,
// and each keeps its own answer.
import { expect, spyOn, test } from "bun:test";
import { writeFirst } from "../../packages/hub/src/adapters/writer-turn.ts";
import {
  changed,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { accepted, onPostgres, unchanged } from "./hub-storage-fixture.ts";
import { digest } from "./hub-measurement-fixture.ts";
import {
  type GatheredGroup,
  gatheringWaiting,
} from "../../packages/hub/src/storage/gathered-decisions.ts";
import { disk } from "../../packages/hub/src/storage/disk-flush.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { delivery, pull } from "./hub-storage-read-fixture.ts";

const noQueries: Queries = {
  all: () => [],
  run: () => undefined,
};

const nonce = (value: string) => ({
  credentialId: "key",
  nonce: value,
  retainUntilAtMs: 900,
});

test("deliveries that wait together are one decision, and one that conflicts is refused alone", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const before = hub.partitionHead(pull.partition)?.sequence ?? 0;
  const other = { ...pull, target: '["pull",8]' };
  expect(
    await Promise.all([
      hub.recordWebhookDelivery(delivery(pull, "first")),
      hub.recordWebhookDelivery({
        ...delivery(pull, "first"),
        bodyDigest: digest("e"),
      }),
      hub.recordWebhookDelivery(delivery(pull, "first")),
      hub.recordWebhookDelivery(delivery(other, "second")),
    ]),
  ).toEqual([
    accepted,
    { ok: false, code: "revision-conflict" },
    unchanged,
    accepted,
  ]);
  expect(hub.partitionHead(pull.partition)?.sequence).toBe(before + 1);
  // The group is closed: a later one is a decision of its own.
  expect(await hub.recordWebhookDelivery(delivery(other, "third"))).toEqual(
    accepted,
  );
  expect(hub.partitionHead(pull.partition)?.sequence).toBe(before + 2);
});

test("nonces that wait together are each recorded once", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  using flush = spyOn(disk, "flush");
  const answers = await Promise.allSettled([
    hub.recordNonce(nonce("one")),
    hub.recordNonce(nonce("one")),
    hub.recordNonce({ ...nonce("bad"), retainUntilAtMs: -1 }),
    hub.recordNonce(nonce("two")),
  ]);
  expect(
    answers.map((answer) =>
      answer.status === "fulfilled" ? answer.value : answer.status,
    ),
  ).toEqual(["recorded", "reused", "rejected", "recorded"]);
  // The database and the run file, once for all of them.
  if (!onPostgres) expect(flush).toHaveBeenCalledTimes(2);
  expect(await hub.recordNonce(nonce("two"))).toBe("reused");
});

test.skipIf(onPostgres)(
  "a flush that fails acknowledges none of those that waited together",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    using _broken = spyOn(disk, "flush").mockRejectedValue(new Error("EIO"));
    expect(
      await Promise.all([
        hub.recordNonce(nonce("one")),
        hub.recordNonce(nonce("two")),
      ]),
    ).toEqual(["unavailable", "unavailable"]);
    expect(
      await Promise.all([
        hub.recordWebhookDelivery(delivery(pull, "first")),
        hub.recordWebhookDelivery(delivery(pull, "second")),
      ]),
    ).toEqual([
      { ok: false, code: "recovery-paused" },
      { ok: false, code: "recovery-paused" },
    ]);
  },
);

test("an urgent decision never joins one that waits longer", async () => {
  const groups: GatheredGroup[] = [];
  const gathered = gatheringWaiting({ barriers: () => 0 }, (group) =>
    groups.push(group),
  );
  const ask = (name: string) =>
    gathered("work", [], () => ({ ...changed, name }));
  const asked = [
    ask("chat"),
    writeFirst(() => ask("renewal")),
    ask("reply"),
    writeFirst(() => ask("second renewal")),
  ];
  expect(groups.map(({ parts }) => parts.length)).toEqual([2, 2]);
  for (const { parts } of groups)
    for (const { decide, answer } of parts) answer.resolve(decide(noQueries));
  expect(await Promise.all(asked)).toEqual([
    { ...changed, name: "chat" },
    { ...changed, name: "renewal" },
    { ...changed, name: "reply" },
    { ...changed, name: "second renewal" },
  ]);
});
