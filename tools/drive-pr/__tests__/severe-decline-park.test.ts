/** A refused decline stays open and can be parked for a person. */
import { describe, expect, it } from "bun:test";
import { parseAnswerComment } from "../../../packages/harness/src/skills/drive-pr/lib/answer-forms.ts";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ago,
  declineForge,
  type DeclineForge,
  HIGH,
  ruling,
  TRIAGE,
  useDeclineForge,
} from "./severe-decline-fixture.ts";
import { parkedDecision } from "./severe-decline-park-fixture.ts";

useDeclineForge();

const T = "PRRT_a";
const HEAD = "a".repeat(40);
const reply = { stdin: "**rejected** — the caller checks the token first." };
const pass = (f: DeclineForge) =>
  f.state(["bump-attempt", "12", "--head", HEAD]);
const park = (f: DeclineForge) =>
  f.state(
    ["park", "12", "--key", T, "--kind", "thread", "--class", "human-decision"],
    JSON.stringify(parkedDecision("human-decision")),
  );

/** A thread whose decline one pass had refused. */
async function refused(): Promise<DeclineForge> {
  const f = declineForge({ [T]: [{ body: HIGH }] });
  await pass(f);
  expectSpawnExit(await f.run(TRIAGE, [T], reply), 7);
  return f;
}

describe("parking a severe finding without a ruling", () => {
  it("keeps the debt when a pass records an incomplete or stale ruling", async () => {
    for (const input of [
      { key: T, verdict: "rejected" },
      ruling(T, { contextAt: ago(200) }),
    ]) {
      const f = await refused();
      expectSpawnExit(await f.rule(input), 0);
      expect((await f.read()).severeDeclines).toMatchObject([
        { key: T, status: "owed" },
      ]);
      expectSpawnExit(await park(f), 0);
      expect((await f.read()).parked).toMatchObject([{ key: T }]);
    }
  });

  for (const text of [
    "approve",
    "choose Fix it",
    "choose Defer it",
    "choose Decline it",
    "No, fix the hole before merging.",
  ]) {
    it(`keeps a decline refused when the person answers "${text}"`, async () => {
      const f = await refused();
      await pass(f);
      expectSpawnExit(await park(f), 0);
      const item = (await f.read()).parked[0];
      if (item?.at === undefined) throw new Error("the finding was not parked");
      const answer = parseAnswerComment(
        item,
        {
          author: "lead",
          authorRepositoryWriter: true,
          association: "MEMBER",
          at: isoFromMs(parseMs(item.at) + 1_000),
          url: "https://example.invalid/answer",
          body: text,
        },
        "thread",
      );
      expect(answer).not.toBeNull();
      const chosen =
        text === "approve"
          ? "Fix it"
          : text.startsWith("choose ")
            ? text.slice(7)
            : undefined;
      expect(answer?.choice?.option).toBe(chosen);
      expectSpawnExit(
        await f.state(
          ["unpark", "12", "--key", T, "--parked-at", item.at, "--stdin"],
          JSON.stringify([{ key: T, answers: [answer] }]),
        ),
        0,
      );
      expectSpawnExit(await f.run(TRIAGE, [T], reply), 7);
      expect(f.resolved(T)).toBe(false);
      expect(f.bodies(T)).toHaveLength(1);
    });
  }
});
