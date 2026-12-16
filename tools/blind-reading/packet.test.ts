import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import { accountId, blindPacket, packetText, reviewView } from "./packet.ts";
import { REVIEW_AT, contextOf, diffOf, rawCase } from "./test-cases.ts";

describe("packet.ts", () => {
  it("builds the blind packet from only the diff and bounded context", () => {
    const sample = selectSample([
      rawCase({
        number: 1,
        title: "A misleading title",
        commitMessages: ["A commit message that explains nothing"],
        checks: [{ name: "gates", conclusion: "success" }],
        futureFixes: ["a later fix that changes the story"],
        reviews: [
          {
            head: "1".padStart(40, "0"),
            at: REVIEW_AT,
            body: "Prior review text",
          },
        ],
      }),
    ]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const packet = blindPacket(c);
    const text = packetText(packet);
    expect(text).toContain("diff --git a/src/orders.ts b/src/orders.ts");
    expect(text).toContain("1: export function total(items: number[]) {");
    expect(text).not.toContain("Adds an empty-cart guard.");
    expect(text).not.toContain("A misleading title");
    expect(text).not.toContain("A commit message");
    expect(text).not.toContain("Empty orders should not count as one.");
    expect(text).not.toContain("Prior review text");
    expect(text).not.toContain("gates");
    expect(text).not.toContain("later fix");
    expect(Object.keys(packet)).toEqual(
      expect.arrayContaining([
        "case",
        "head",
        "diff",
        "context",
        "missing",
        "id",
      ]),
    );
    expect(Object.keys(packet).sort()).toEqual([
      "case",
      "context",
      "diff",
      "head",
      "id",
      "missing",
    ]);
  });

  it("keeps a changed description out of the reader's input", () => {
    const number = 2;
    const first = selectSample([
      rawCase({
        number,
        descriptions: [
          {
            head: "2".padStart(40, "0"),
            at: "2026-11-02T09:00:00Z",
            text: "The first description.",
          },
        ],
      }),
    ]);
    const second = selectSample([
      rawCase({
        number,
        descriptions: [
          {
            head: "2".padStart(40, "0"),
            at: "2026-11-02T09:00:00Z",
            text: "A completely rewritten description.",
          },
        ],
      }),
    ]);
    const a = first.cases[0];
    const b = second.cases[0];
    if (a === undefined || b === undefined) throw new Error("no case");
    const packetA = blindPacket(a);
    const packetB = blindPacket(b);
    expect(packetA.id).toBe(packetB.id);
    expect(packetText(packetA)).toBe(packetText(packetB));
    expect(packetText(packetA)).not.toContain("description");
  });

  it("bounds the context lines around a hunk", () => {
    const sample = selectSample([
      rawCase({
        number: 3,
        diff: diffOf(3),
        context: [{ path: "src/orders.ts", text: contextOf(3) }],
      }),
    ]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const zero = blindPacket(c, { contextLines: 0, contextBytes: 40_000 });
    expect(zero.context[0]?.lines.map((line) => line.number)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    const one = blindPacket(c, { contextLines: 1, contextBytes: 40_000 });
    expect(one.context[0]?.lines.map((line) => line.number)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(zero.id).not.toBe(one.id);
  });

  it("truncates the context at the byte budget and reports it", () => {
    const sample = selectSample([
      rawCase({
        number: 4,
        diff: diffOf(3),
        context: [{ path: "src/orders.ts", text: contextOf(3) }],
      }),
    ]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const packet = blindPacket(c, { contextLines: 1, contextBytes: 30 });
    expect(packet.context).toHaveLength(0);
    expect(packet.missing.some((note) => note.includes("truncated"))).toBe(
      true,
    );
  });

  it("reports a changed path with no context supplied", () => {
    const sample = selectSample([rawCase({ number: 5, context: [] })]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const packet = blindPacket(c);
    expect(packet.context).toHaveLength(0);
    expect(packet.missing).toEqual(["context: src/orders.ts (not supplied)"]);
  });

  it("changes the packet id when the diff changes", () => {
    const one = selectSample([rawCase({ number: 6, diff: diffOf(3) })]);
    const two = selectSample([rawCase({ number: 6, diff: diffOf(4) })]);
    const a = one.cases[0];
    const b = two.cases[0];
    if (a === undefined || b === undefined) throw new Error("no case");
    expect(blindPacket(a).id).not.toBe(blindPacket(b).id);
  });

  it("builds separate review views with and without the frozen account", () => {
    const sample = selectSample([
      rawCase({
        number: 7,
        title: "A title",
        commitMessages: ["A commit message"],
        checks: [{ name: "gates" }],
        futureFixes: ["a later fix"],
        reviews: [
          {
            head: "7".padStart(40, "0"),
            at: REVIEW_AT,
            body: "Prior review text",
          },
        ],
      }),
    ]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const packet = blindPacket(c);
    const ordinary = reviewView(c, packet, null);
    const assisted = reviewView(c, packet, "The independent account.");
    expect(ordinary.account).toBeNull();
    expect(assisted.account).toBe("The independent account.");
    expect(ordinary.description).toBe("Adds an empty-cart guard.");
    expect(ordinary.issue.acceptanceCriteria).toEqual([
      "An empty order returns zero.",
    ]);
    const ordinaryText = JSON.stringify(ordinary);
    const assistedText = JSON.stringify(assisted);
    expect(ordinaryText).not.toContain("The independent account.");
    expect(assistedText).toContain("The independent account.");
    for (const text of [ordinaryText, assistedText]) {
      expect(text).not.toContain("A title");
      expect(text).not.toContain("A commit message");
      expect(text).not.toContain("Prior review text");
      expect(text).not.toContain("gates");
      expect(text).not.toContain("later fix");
    }
  });

  it("derives an account digest from the packet and its text", () => {
    const sample = selectSample([rawCase({ number: 8 })]);
    const c = sample.cases[0];
    if (c === undefined) throw new Error("no case");
    const packet = blindPacket(c);
    const first = accountId(packet, "Observable behaviour.");
    const same = accountId(packet, "Observable behaviour.");
    const changed = accountId(packet, "Another account.");
    expect(first).toBe(same);
    expect(first).not.toBe(changed);
    expect(first).toHaveLength(64);
  });
});
