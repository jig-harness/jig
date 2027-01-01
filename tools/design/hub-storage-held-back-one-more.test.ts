// Scope: what a row says of the one more round that a person asked for. How a
// held-back reason begins, goes on and ends lives in
// `hub-storage-held-back-changes.test.ts`. SQLite and PostgreSQL say the same.
import { expect, test } from "bun:test";
import {
  askOneMore,
  asked,
  begin,
  CLEAN,
  control,
  finish,
  giveBack,
  HOUR,
  head,
  type On,
  reasonOf,
  releaseAll,
  TO_ANSWER,
} from "./hub-storage-held-back-fixture.ts";
import { checkNode, MINUTE } from "./hub-storage-older-base-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("a row says of one more round what it waits for, that it started and that it ended", async () => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await on.ingest(TO_ANSWER);
  says("waits for a machine to take it");
  await on.reopen();
  says("waits for a machine to take it");
  const attempt = await begin(on);
  says("has started");
  expect(on.hub().roundsToOffer("forge", "repository")).toEqual([]);
  await finish(f, on, attempt);
  // Also when it ended before anybody looked, and after a restart.
  await on.reopen();
  says("has started and ended");
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  says("has started and ended");
  expect(on.work()?.repair?.decision).toEqual({
    kind: "person",
    reason: "no-progress",
  });
  on.advance(24 * HOUR);
  expect(reasonOf(on)).not.toContain("One more round");
});

test("a round that a machine gave back before its start has not started", async () => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await on.ingest(TO_ANSWER);
  const attempt = await begin(on);
  on.advance(1000);
  await giveBack(on, attempt, "refused-before-launch");
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  says("waits for a machine to take it");
});

test.each<[string, string, (on: On) => Promise<unknown>]>([
  [
    "a new commit",
    "did not start, because a new commit came first",
    (on) => on.ingest({ ...TO_ANSWER, head: head(2) }),
  ],
  [
    "nothing left to repair",
    "is not needed: Jig read the pull request again and found nothing to repair",
    (on) => on.ingest(CLEAN),
  ],
  [
    "checks that run again",
    "has not started yet",
    (on) => on.ingest({ ...TO_ANSWER, checks: [checkNode("PENDING")] }),
  ],
  [
    "a hold",
    "waits until what holds the pull request is lifted",
    (on) => control(on, "hold"),
  ],
  [
    "a stop",
    "did not start, because a stop came first",
    (on) => control(on, "stop"),
  ],
])("a row says what came before one more round: %s", async (_, words, come) => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await come(on);
  says(words);
  await on.reopen();
  says(words);
});

test.each<[string, (on: On) => Promise<unknown>]>([
  [
    "three machines gave the round back before its start",
    async (on) => {
      await on.ingest(TO_ANSWER);
      for (let time = 0; time < 3; time += 1) {
        const attempt = await begin(on);
        on.advance(1000);
        await giveBack(on, attempt, "refused-before-launch");
        on.advance(MINUTE);
        await on.ingest(TO_ANSWER);
      }
    },
  ],
  [
    "another commit came, then the first one again",
    async (on) => {
      await on.ingest({ ...TO_ANSWER, head: head(2) });
      on.advance(MINUTE);
      await on.ingest(TO_ANSWER);
    },
  ],
  [
    "the pull request was closed and opened again",
    async (on) => {
      await on.ingest({ ...TO_ANSWER, state: "CLOSED" });
      on.advance(MINUTE);
      await on.ingest(TO_ANSWER);
    },
  ],
])("a request that ended without a round says so: %s", async (_, end) => {
  using f = recoveryFixture();
  const { on, says } = await asked(f);
  using _on = on;
  await end(on);
  says("ended without a start; a person can ask again");
  expect(on.hub().roundsToOffer("forge", "repository")).toEqual([]);
  await on.reopen();
  says("ended without a start; a person can ask again");

  // Behind a hold nobody can ask, and lifting it starts nothing either.
  await control(on, "hold");
  says("ended without a start");
  releaseAll(f);
  on.advance(MINUTE);
  await on.ingest(TO_ANSWER);
  const again = await askOneMore(on, "two");
  expect(reasonOf(on)).toContain(
    `One more round, asked for at ${again}, waits until Jig has read`,
  );
});
