import { describe, expect, test } from "bun:test";
import { buildPacket } from "./packet.ts";
import { B, C, pair, WORKED, WORKED_STUDY } from "./test-worked-packet.ts";

const made = () => buildPacket(WORKED_STUDY, WORKED);

describe("the grading packet", () => {
  test("is the same when it is made twice, and whatever order the pairs arrive in", () => {
    expect(made()).toEqual(made());
    const { packet, key } = buildPacket(WORKED_STUDY, WORKED.toReversed());
    expect(packet).toEqual(made().packet);
    expect(key).toEqual(made().key);
  });

  test("is the same when the two reports change places, whoever said a thing first", () => {
    const loud = { ...B, id: "J1", claim: B.claim.toUpperCase() };
    const pairs = [...WORKED, pair("U", [[B, "dismiss"]], [loud])];
    const swapped = pairs.map((one) => ({
      ...one,
      check: one.assisted,
      assisted: one.check,
    }));
    const { packet, key } = buildPacket(WORKED_STUDY, swapped);
    const before = buildPacket(WORKED_STUDY, pairs);
    expect(packet).toEqual(before.packet);
    expect(key).not.toEqual(before.key);
  });

  test("says nothing of an arm, a decision, a cohort or a local identifier", () => {
    const { packet } = made();
    const text = JSON.stringify(packet);
    for (const word of [
      "dismiss",
      "uncertain",
      '"confirm"',
      "disposition",
      "addition",
      "judge",
      "assisted",
      "baseline",
      "ordinary",
      "incident",
      "control",
      "cohort",
      "simulated",
      "event-verified",
    ])
      expect({ word, found: text.includes(word) }).toEqual({
        word,
        found: false,
      });
    // The keys of every object it holds, so a new field has to be thought about here.
    const keys = new Set<string>();
    JSON.stringify(packet, (key, value) => {
      keys.add(key);
      return value;
    });
    expect([...keys].filter((key) => !/^\d*$/.test(key)).sort()).toEqual([
      "about",
      "base",
      "case",
      "cases",
      "cause",
      "claim",
      "digest",
      "evidence",
      "head",
      "id",
      "item",
      "kind",
      "observations",
      "recommendation",
      "recommendations",
      "rubric",
      "scope",
      "study",
      "text",
      "version",
    ]);
    const ids = new Set(["A", "B", "C", "E1", "F1"]);
    const items = [...packet.observations, ...packet.recommendations];
    expect(items.filter(({ item }) => ids.has(item))).toEqual([]);
  });

  test("lists every claim and recommendation of either report once, each recommendation with what it is about", () => {
    const { packet } = made();
    expect(packet.observations).toHaveLength(5);
    expect(packet.recommendations).toHaveLength(5);
    const narrow = packet.recommendations.find(
      ({ recommendation }) => recommendation === B.recommendation,
    );
    const gap = packet.observations.find(({ claim }) => claim === B.claim);
    expect(narrow?.about).toEqual([gap?.item as string]);
  });

  test("orders its lists by content and study, not by case or report", () => {
    const order = (study: string) =>
      buildPacket(study, WORKED).packet.observations.map(({ claim }) => claim);
    expect(order(WORKED_STUDY).toSorted()).toEqual(
      order("b".repeat(64)).toSorted(),
    );
    const orders = ["a", "b", "c", "d", "e"].map((one) =>
      order(one.repeat(64)).join("\n"),
    );
    expect(new Set(orders).size).toBeGreaterThan(1);
  });

  test("takes words that differ only in case, spacing and a last full stop as one item", () => {
    const reworded = {
      ...B,
      id: "again",
      claim: "no area covering the change  owns its tests",
      recommendation: "narrow the selection",
    };
    const { packet, key } = buildPacket(WORKED_STUDY, [
      pair("T", [[B, "dismiss"]], [reworded]),
    ]);
    expect(packet.recommendations).toHaveLength(1);
    expect(packet.observations).toHaveLength(1);
    // What the judge dismissed and then gave itself is in both reports.
    expect(key.recommendations[0]?.arms).toEqual({
      check: true,
      assisted: true,
    });
  });

  test("keeps the same advice for another cause or another case apart", () => {
    const other = { ...C, recommendation: B.recommendation };
    const { packet } = buildPacket(WORKED_STUDY, [
      pair("T", [[B, "confirm"]], [other]),
      pair("U", [[B, "confirm"]]),
    ]);
    expect(packet.recommendations).toHaveLength(3);
  });

  test("has a digest that ignores the evidence's text, which may expire before the claims do", () => {
    const without = WORKED.map((one) => ({
      ...one,
      evidence: one.evidence.map((piece) => ({ ...piece, text: null })),
    }));
    expect(buildPacket(WORKED_STUDY, without).packet.digest).toBe(
      made().packet.digest,
    );
  });
});
