import { describe, expect, it } from "bun:test";
import { graderPacket, gradingPacket } from "./shuffle.ts";
import { freeze, rawCase } from "./test-cases.ts";

describe("shuffle.ts", () => {
  it("shares one unlabeled entry for equivalent claims from both arms", () => {
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { "example/orders#1": "Observable behaviour." },
      [
        {
          case: "example/orders#1",
          arm: "ordinary",
          class: "accurate-summary",
          claim: "Adds  an empty cart guard.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: "example/orders#1",
          arm: "account",
          class: "accurate-summary",
          claim: "Adds an empty cart guard.",
          evidence: [],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    expect(frozen.packet.entries).toHaveLength(1);
    const entry = frozen.packet.entries[0];
    if (entry === undefined) throw new Error("no entry");
    expect(entry.claim).toBe("Adds an empty cart guard.");
    expect(Object.keys(entry).sort()).toEqual([
      "case",
      "claim",
      "class",
      "evidence",
      "id",
    ]);
    expect("arm" in entry).toBe(false);
    expect("known" in entry).toBe(false);
    const owners = frozen.packet.owners.get(entry.id) ?? [];
    expect(owners.map((owner) => owner.arm).sort()).toEqual([
      "account",
      "ordinary",
    ]);
  });

  it("merges evidence of equivalent claims", () => {
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { "example/orders#1": "Observable behaviour." },
      [
        {
          case: "example/orders#1",
          arm: "ordinary",
          class: "accurate-summary",
          claim: "Adds a guard.",
          evidence: ["src/orders.ts:2"],
          comparedAt: "2026-11-02T12:00:00Z",
        },
        {
          case: "example/orders#1",
          arm: "account",
          class: "accurate-summary",
          claim: "Adds  a guard.",
          evidence: ["src/orders.ts:3"],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    expect(frozen.packet.entries[0]?.evidence).toEqual([
      "src/orders.ts:2",
      "src/orders.ts:3",
    ]);
  });

  it("hands the grader entries and seed without the owners map", () => {
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { "example/orders#1": "Observable behaviour." },
      [
        {
          case: "example/orders#1",
          arm: "account",
          class: "scope-creep",
          claim: "Rewrites the view.",
          evidence: ["src/orders.ts:2"],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const grader = graderPacket(frozen.packet, frozen.cases);
    expect(Object.keys(grader).sort()).toEqual([
      "descriptions",
      "entries",
      "seed",
    ]);
    expect(grader.descriptions).toEqual({
      "example/orders#1": "Adds an empty-cart guard.",
    });
    expect("owners" in grader).toBe(false);
    expect(grader.entries).toEqual(frozen.packet.entries);
  });

  it("keeps a claim from only one arm on one owner", () => {
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { "example/orders#1": "Observable behaviour." },
      [
        {
          case: "example/orders#1",
          arm: "account",
          class: "scope-creep",
          claim: "Rewrites the view.",
          evidence: ["src/orders.ts:2"],
          comparedAt: "2026-11-02T12:00:00Z",
        },
      ],
    );
    const entry = frozen.packet.entries[0];
    if (entry === undefined) throw new Error("no entry");
    const owners = frozen.packet.owners.get(entry.id) ?? [];
    expect(owners).toHaveLength(1);
    expect(owners[0]?.arm).toBe("account");
  });

  it("shuffles deterministically with a seed and rereads the same input alike", () => {
    const claims = [
      {
        case: "example/orders#1",
        arm: "account",
        class: "accurate-summary",
        claim: "Claim one.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: "example/orders#1",
        arm: "account",
        class: "harmless-wording",
        claim: "Claim two.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: "example/orders#1",
        arm: "account",
        class: "accurate-summary",
        claim: "Claim three.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: "example/orders#1",
        arm: "account",
        class: "harmless-wording",
        claim: "Claim four.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
      {
        case: "example/orders#1",
        arm: "account",
        class: "accurate-summary",
        claim: "Claim five.",
        evidence: [],
        comparedAt: "2026-11-02T12:00:00Z",
      },
    ];
    const frozen = freeze(
      [rawCase({ number: 1 })],
      { "example/orders#1": "Account." },
      claims,
    );
    const again = gradingPacket([...frozen.claims].reverse(), 1);
    expect(again.entries).toEqual(frozen.packet.entries);
    const other = gradingPacket(frozen.claims, 7);
    expect(other.entries.map((entry) => entry.claim)).not.toEqual(
      frozen.packet.entries.map((entry) => entry.claim),
    );
    expect(other.entries.map((entry) => entry.id).sort()).toEqual(
      frozen.packet.entries.map((entry) => entry.id).sort(),
    );
  });
});
