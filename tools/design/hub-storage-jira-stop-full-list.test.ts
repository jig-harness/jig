// Scope: full-list and unlisted-mark cases for a stopped Jira project (evidence
// beyond 50 pieces, repeated confirmations, and projects leaving and re-entering
// configuration). Split from `hub-storage-jira-stop.test.ts`.
import { strict as assert } from "node:assert";
import { expect, setDefaultTimeout, test } from "bun:test";
import type { JiraEvidence } from "../../packages/protocol/src/jira-claim.ts";
import { accepted, unchanged } from "./hub-storage-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import {
  START,
  MINUTE,
  project,
  marker,
  site,
  ownerRows,
} from "./hub-storage-jira-stop-fixture.ts";

// Each restart flushes to disk, which a busy machine does slowly.
setDefaultTimeout(30_000);

/** The nth piece of a list, all dated within a minute. */
const nth = (n: number) => marker(`${9_000 + n}`, START + n);

test("a piece beyond a full list is not kept, but the stop says that more came", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const other = await on.held("10002", "601");
  for (let n = 1; n <= 50; n += 1)
    expect(await on.report(lease, nth(n))).toEqual(accepted);
  // Neither a known piece nor an edit of one is more than the list holds.
  expect(await on.report(lease, nth(50))).toEqual(unchanged);
  expect(await on.report(lease, marker("9001", START + 60))).toEqual(accepted);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  // Nor is one that is old.
  const old = marker("7001", START - 6 * MINUTE);
  expect(await on.report(lease, old)).toEqual(unchanged);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");

  expect(await on.report(lease, nth(51))).toEqual(accepted);
  const marked = () => {
    const stored = on.stored("10001");
    expect(stored).toMatchObject({ hasUnlisted: true });
    expect(stored?.evidence).toHaveLength(50);
    expect(stored?.evidence?.map(({ id }) => id)).not.toContain("9051");
  };
  marked();
  // It is said once, whoever tells more and however often.
  const rows = ownerRows(f).length;
  for (const n of [51, 52, 53, 51])
    expect(await on.report(lease, nth(n))).toEqual(unchanged);
  expect(ownerRows(f)).toHaveLength(rows);
  // An edit of a kept piece, a stop of the other project, a restart and a
  // restore leave the mark.
  expect(await on.report(lease, marker("9002", START + 61))).toEqual(accepted);
  expect(await on.report(other, marker("77001", START + 1))).toEqual(accepted);
  marked();
  expect(on.stored("10002")).not.toHaveProperty("hasUnlisted");
  await on.reopen();
  marked();
  await on.reopen("restore");
  marked();

  // The word is told of it in its own decision, and ends it.
  const covered: unknown[] = [];
  on.clock.nowMs += 60 * MINUTE;
  expect(
    await on.hub.confirmSourceOwner(
      project("10001"),
      "operator",
      (evidenceOf) =>
        covered.push(
          evidenceOf(project("10001")),
          evidenceOf(project("10002")),
        ),
    ),
  ).toEqual(accepted);
  expect(covered).toMatchObject([
    { evidence: { length: 50 }, hasUnlisted: true },
    { evidence: [{ id: "77001" }] },
  ]);
  expect(covered[1]).not.toHaveProperty("hasUnlisted");
  const joined = { authorityGeneration: 2 };
  expect(
    await on.report(lease, marker("8001", on.clock.nowMs), joined),
  ).toEqual(accepted);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  expect(on.stored("10001")?.evidence).toHaveLength(1);
});

test("a stopped project that is not configured keeps the mark over the operator's word", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const other = await on.held("10002", "601");
  for (const from of [other, lease])
    for (let n = 1; n <= 51; n += 1)
      expect(await on.report(from, nth(n))).toEqual(accepted);
  on.configure(["10001"]);
  await on.reopen();
  on.clock.nowMs += 60 * MINUTE;
  expect(await on.confirm()).toEqual(accepted);
  const kept = { evidence: { length: 50 }, hasUnlisted: true };
  expect(on.stored("10002")).toMatchObject(kept);
  // The word ended the other one's mark, also for its next stop.
  const next = marker("77001", on.clock.nowMs);
  expect(await on.report(lease, next)).toEqual(accepted);
  expect(on.stored("10001")).toMatchObject({ evidence: [next] });
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  on.configure(["10001", "10002"]);
  await on.reopen();
  expect(on.stored("10002")).toMatchObject(kept);
  expect(await on.confirm()).toEqual(accepted);
  expect(on.stored("10002")).not.toHaveProperty("hasUnlisted");
  expect(on.isStopped("10002")).toBe(false);
});

for (const [pieces, words] of [
  [50, 2],
  [51, 2],
  [100, 8],
  [400, 2],
] as const)
  test(`one word helps with ${pieces} pieces, and so does each of ${words} an hour apart`, async () => {
    using f = recoveryFixture();
    using on = await site(f);
    const lease = await on.held("10001", "501");
    /** How many of the pieces the Hub takes for news. */
    async function told() {
      let news = 0;
      for (let n = 1; n <= pieces; n += 1) {
        const answer = await on.report(lease, nth(n));
        assert(answer.ok);
        if (answer.changed) news += 1;
      }
      return news;
    }
    expect(await told()).toBe(Math.min(pieces, 51));
    for (let word = 1; word <= words; word += 1) {
      on.clock.nowMs += 60 * MINUTE;
      let isTold: boolean | undefined;
      const said = await on.hub.confirmSourceOwner(
        project("10001"),
        "operator",
        (evidenceOf) => {
          isTold = evidenceOf(project("10001"))?.hasUnlisted;
        },
      );
      // Only the first word covers what was not listed, and is told so.
      expect([said, isTold ?? false]).toEqual([
        accepted,
        word === 1 && pieces > 50,
      ]);
      expect([word, await told(), on.isStopped("10001")]).toEqual([
        word,
        0,
        false,
      ]);
      const facts = on.hub.jiraClaimFacts(lease, []);
      expect(facts).toMatchObject({
        value: { confirmedAtMs: on.clock.nowMs - 5 * MINUTE, settled: [] },
      });
      // What Jira dates later stops the project again, until the next word.
      const later = marker("9001", on.clock.nowMs);
      expect(await on.report(lease, later)).toEqual(accepted);
      expect(on.isStopped("10001")).toBe(true);
    }
  });

for (const pieces of [1, 50, 51, 100])
  test(`a project with ${pieces} pieces that is out of the configuration and in again needs one word`, async () => {
    using f = recoveryFixture();
    using on = await site(f);
    const lease = await on.held("10002", "601");
    const joined = { authorityGeneration: 1 };
    const second = (n: number) => marker(`${7_000 + n}`, START + 60 * MINUTE);
    /** How many of these the Hub takes for news. */
    async function told(piece: (n: number) => JiraEvidence) {
      let news = 0;
      for (let n = 1; n <= pieces; n += 1) {
        const answer = await on.report(lease, piece(n), joined);
        assert(answer.ok);
        if (answer.changed) news += 1;
      }
      return news;
    }
    const at = async (minute: number) => {
      on.clock.nowMs = START + minute * MINUTE;
      expect(await on.confirm()).toEqual(accepted);
    };
    const within = async (names: readonly string[]) => {
      on.configure(names);
      await on.reopen();
    };
    const facts = () => {
      const found = on.hub.jiraClaimFacts({ ...lease, ...joined }, []);
      assert(found.ok);
      return found.value;
    };
    const all = Math.min(pieces, 51);
    // A word before: it covers the first pieces by their IDs.
    expect(await told(nth)).toBe(all);
    await at(2);
    on.clock.nowMs = START + 60 * MINUTE;
    expect(await told(second)).toBe(all);

    // Out, a word, a restore and its word. In and out again, and a word.
    await within(["10001"]);
    await at(120);
    await on.reopen("restore");
    joined.authorityGeneration = 2;
    await at(180);
    await within(["10001", "10002"]);
    await within(["10001"]);
    await at(240);
    await within(["10001", "10002"]);
    expect(on.isStopped("10002")).toBe(true);
    expect(facts().confirmedAtMs).toBe(START - 3 * MINUTE);

    // What came before those words is told to the operator. What the first word
    // covered is known.
    const between = marker("6001", START + 90 * MINUTE);
    expect(await on.report(lease, between, joined)).toEqual(
      pieces > 50 ? unchanged : accepted,
    );
    const ids = on.stored("10002")?.evidence?.map(({ id }) => id);
    expect(ids).toHaveLength(Math.min(pieces + 1, 50));
    expect(ids?.includes("6001")).toBe(pieces === 1);
    expect(on.stored("10002")?.hasUnlisted ?? false).toBe(pieces >= 50);
    if (pieces <= 50) expect(await told(nth)).toBe(0);

    // The first word that covers the project ends its own time, however often
    // the same is told again. A later piece stops it until the next word.
    for (const minute of [300, 360]) {
      await at(minute);
      expect([await told(nth), await told(second)]).toEqual([0, 0]);
      expect(await on.report(lease, between, joined)).toEqual(unchanged);
      expect(on.isStopped("10002")).toBe(false);
      expect(facts().confirmedAtMs).toBe(on.clock.nowMs - 5 * MINUTE);
      expect(JSON.stringify(ownerRows(f).at(-1))).not.toContain("ownSinceMs");
      const later = marker("6002", on.clock.nowMs);
      expect(await on.report(lease, later, joined)).toEqual(accepted);
      expect(on.isStopped("10002")).toBe(true);
    }
  });
