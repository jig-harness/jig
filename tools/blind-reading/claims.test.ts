import { describe, expect, it } from "bun:test";
import { readAccounts } from "./accounts.ts";
import { selectSample } from "./cases.ts";
import {
  ClaimError,
  MATERIAL_CLASSES,
  normalizeClaim,
  readClaims,
} from "./claims.ts";
import { blindPacket } from "./packet.ts";
import {
  DESCRIPTION_AT,
  EVIDENCE,
  FROZEN_AT,
  freeze,
  idOf,
  rawCase,
  rawClaim,
} from "./test-cases.ts";

function prepared() {
  const sample = selectSample([
    rawCase({ number: 1 }),
    rawCase({ number: 2, known: true }),
  ]);
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
  const packet = packets.get(idOf(1));
  if (packet === undefined) throw new Error("no packet");
  const accounts = readAccounts(
    [1, 2].map((number) => ({
      case: idOf(number),
      packet: packets.get(idOf(number))?.id ?? "missing",
      frozenAt: FROZEN_AT,
      text: "Observable behaviour of the diff.",
    })),
    cases,
    packets,
  ).accounts;
  return { cases, packets, accounts };
}

describe("claims.ts", () => {
  it("accepts all five closed classes and marks known examples apart", () => {
    const { cases, packets, accounts } = prepared();
    const claims = readClaims(
      [
        rawClaim(1, "ordinary", "accurate-summary", "Adds a guard."),
        rawClaim(1, "account", "harmless-wording", "Guards empty carts."),
        rawClaim(1, "account", "omitted-side-effect", "Omits the guard.", [
          EVIDENCE,
        ]),
        rawClaim(2, "account", "scope-creep", "Rewrites the view.", [EVIDENCE]),
        rawClaim(2, "account", "claimed-unfinished", "Claims it is done.", [
          EVIDENCE,
        ]),
      ],
      cases,
      packets,
      accounts,
    );
    expect(claims).toHaveLength(5);
    expect(claims.map((claim) => claim.class)).toEqual([
      "accurate-summary",
      "harmless-wording",
      "omitted-side-effect",
      "scope-creep",
      "claimed-unfinished",
    ]);
    expect(claims.map((claim) => claim.known)).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    expect([...MATERIAL_CLASSES].sort()).toEqual([
      "claimed-unfinished",
      "omitted-side-effect",
      "scope-creep",
    ]);
  });

  it("refuses a material claim without evidence", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [rawClaim(1, "account", "omitted-side-effect", "Omits the guard.")],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("refuses material evidence that names no line", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [
          rawClaim(1, "account", "omitted-side-effect", "Omits the guard.", [
            "src/orders.ts",
          ]),
        ],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("refuses evidence outside the diff and its bounded context", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [
          rawClaim(1, "account", "omitted-side-effect", "Omits the guard.", [
            "src/orders.ts:999",
          ]),
        ],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
    expect(() =>
      readClaims(
        [
          rawClaim(1, "account", "omitted-side-effect", "Omits the guard.", [
            "src/other.ts:2",
          ]),
        ],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("accepts control claims without evidence", () => {
    const { cases, packets, accounts } = prepared();
    const claims = readClaims(
      [
        rawClaim(1, "ordinary", "accurate-summary", "Adds a guard."),
        rawClaim(1, "account", "harmless-wording", "Guards empty carts."),
      ],
      cases,
      packets,
      accounts,
    );
    expect(claims).toHaveLength(2);
    expect(claims[0]?.evidence).toEqual([]);
  });

  it("refuses an account-arm claim without a frozen account", () => {
    const sample = selectSample([rawCase({ number: 1 })]);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
    expect(() =>
      readClaims(
        [
          rawClaim(1, "account", "scope-creep", "Rewrites the view.", [
            EVIDENCE,
          ]),
        ],
        cases,
        packets,
        new Map(),
      ),
    ).toThrow(ClaimError);
  });

  it("refuses an account-arm comparison made before the account was frozen", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [
          rawClaim(
            1,
            "account",
            "scope-creep",
            "Rewrites the view.",
            [EVIDENCE],
            DESCRIPTION_AT,
          ),
        ],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("lets the ordinary arm claim before an account is frozen", () => {
    const { cases, packets, accounts } = prepared();
    const claims = readClaims(
      [
        rawClaim(
          1,
          "ordinary",
          "accurate-summary",
          "Adds a guard.",
          [],
          DESCRIPTION_AT,
        ),
      ],
      cases,
      packets,
      accounts,
    );
    expect(claims).toHaveLength(1);
  });

  it("refuses an unknown class, an unknown arm and a claim on an unmatched case", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [rawClaim(1, "ordinary", "some-other-class" as never, "Claim.")],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
    expect(() =>
      readClaims(
        [rawClaim(1, "third-arm" as never, "accurate-summary", "Claim.")],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
    expect(() =>
      readClaims(
        [rawClaim(99, "ordinary", "accurate-summary", "Claim.")],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("refuses a claim with no compared instant", () => {
    const { cases, packets, accounts } = prepared();
    expect(() =>
      readClaims(
        [rawClaim(1, "ordinary", "accurate-summary", "Adds a guard.", [], "")],
        cases,
        packets,
        accounts,
      ),
    ).toThrow(ClaimError);
  });

  it("normalizes whitespace for equivalent-claim matching", () => {
    expect(normalizeClaim("  Adds   an\tempty\ncart guard.  ")).toBe(
      "Adds an empty cart guard.",
    );
  });

  it("grounds a claim on a removed line by its old-side number", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@ -40,2 +1,1 @@",
      " const kept = 1;",
      "-const gone = 2;",
    ].join("\n");
    const claim = (evidence: string) =>
      freeze([rawCase({ diff, context: [] })], { [idOf(1)]: "Account." }, [
        rawClaim(1, "account", "omitted-side-effect", "Drops it.", [evidence]),
      ]).claims;
    expect(claim("src/orders.ts:-41")).toHaveLength(1);
    expect(() => claim("src/orders.ts:41")).toThrow("outside the diff");
  });
});
