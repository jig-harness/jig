import { describe, expect, it } from "bun:test";
import { frozenText, missingAccounts, readAccounts } from "./accounts.ts";
import { selectSample } from "./cases.ts";
import { blindPacket } from "./packet.ts";
import { FROZEN_AT, idOf, rawCase } from "./test-cases.ts";

function prepared() {
  const sample = selectSample([rawCase({ number: 1 })]);
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
  return { sample, cases, packets };
}

describe("accounts.ts", () => {
  it("freezes an account bound to its blind packet", () => {
    const { cases, packets } = prepared();
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const result = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ],
      cases,
      packets,
    );
    expect(result.problems).toEqual([]);
    const account = result.accounts.get(idOf(1));
    if (account === undefined) throw new Error("no frozen account");
    expect(account.packet).toBe(packet.id);
    expect(account.frozenAt).toBe(Date.parse(FROZEN_AT));
    expect(frozenText(account)).toBe("2026-11-02T11:00:00.000Z");
    expect(account.id).toHaveLength(64);
  });

  it("refuses an account written from another input", () => {
    const { cases, packets } = prepared();
    const result = readAccounts(
      [
        {
          case: idOf(1),
          packet: "0".repeat(64),
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ],
      cases,
      packets,
    );
    expect(result.accounts.size).toBe(0);
    expect(result.problems[0]).toContain("another input");
  });

  it("refuses an empty account and one with no frozen instant", () => {
    const { cases, packets } = prepared();
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const empty = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "   ",
        },
      ],
      cases,
      packets,
    );
    expect(empty.accounts.size).toBe(0);
    expect(empty.problems[0]).toContain("empty");

    const undated = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: "not a date",
          text: "Observable behaviour.",
        },
      ],
      cases,
      packets,
    );
    expect(undated.accounts.size).toBe(0);
    expect(undated.problems[0]).toContain("frozen instant");
  });

  it("refuses an account for a case that is not matched", () => {
    const { cases, packets } = prepared();
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const result = readAccounts(
      [
        {
          case: idOf(2),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour.",
        },
      ],
      cases,
      packets,
    );
    expect(result.accounts.size).toBe(0);
    expect(result.problems[0]).toContain("no matched case");
  });

  it("refuses a second account for the same case", () => {
    const { cases, packets } = prepared();
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const result = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "First account.",
        },
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Second account.",
        },
      ],
      cases,
      packets,
    );
    expect(result.accounts.size).toBe(1);
    expect(result.problems[0]).toContain("second account");
  });

  it("reports a matched case with no frozen account", () => {
    const sample = selectSample([
      rawCase({ number: 1 }),
      rawCase({ number: 2 }),
    ]);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const result = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour.",
        },
      ],
      cases,
      packets,
    );
    expect(missingAccounts(sample.cases, result.accounts)).toEqual([
      `${idOf(2)}: no frozen independent account`,
    ]);
  });
});
