/**
 * dispatch: a drive parked on the circuit breaker (`divergence-stop`,
 * `round-ceiling`) whose person's answer keeps it stopped is stopped by that
 * person, never re-armed; an answer that drives on re-arms it.
 */
import { describe, expect, it } from "bun:test";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/schema.ts";
import {
  type CeilingFacts,
  divergenceDecision,
  DIVERGENCE_PARK,
  ROUND_CEILING_PARK,
  roundCeilingDecision,
} from "../../skills/drive-pr/scripts/lib/driver/circuit-park.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { classifyLedger } from "../lib/sources/ledgers.ts";
import { readPark } from "../lib/sources/park-reading.ts";
import { ledgerParks, parkOutcomes } from "../lib/park-events.ts";
import { SLUG, stoppedLedger } from "./fixtures.ts";

const NOW = Date.parse("2026-10-31T00:00:00.000Z");
const WINDOW = 240 * 60_000;
const PARKED_AT = "2026-10-30T21:00:00.000Z";

const FACTS: CeilingFacts = {
  pr: "7",
  rounds: 12,
  hoursDriven: 30,
  ceiling: 12,
  ceilingSource: "drive.max_total_rounds",
  raised: 0,
  wallClock: null,
  cause: "rounds",
  block: 4,
  overrideCommand: "bun arm-drive.ts 7 --past-ceiling",
};

const divergence: ParkedItem = {
  key: DIVERGENCE_PARK,
  kind: "finding",
  reason: "diverging",
  round: 6,
  at: PARKED_AT,
  decision: divergenceDecision("7", [], 2),
};

const ceiling: ParkedItem = {
  key: ROUND_CEILING_PARK,
  kind: "finding",
  reason: "ceiling",
  round: 12,
  at: PARKED_AT,
  decision: roundCeilingDecision(FACTS),
};

const ordinary: ParkedItem = {
  key: "retry-budget",
  kind: "finding",
  reason: "Which retry budget should the client keep?",
  round: 6,
  at: PARKED_AT,
};

let nextId = 900;
/** A member's answer comment on the pull request's conversation. */
const answer = (body: string, createdAt = "2026-10-30T22:00:00Z") => {
  const id = nextId++;
  return {
    id,
    user: { login: "a-maintainer" },
    author_association: "MEMBER",
    authorRepositoryWriter: true,
    created_at: createdAt,
    updated_at: createdAt,
    html_url: `https://github.com/${SLUG}/pull/7#issuecomment-${id}`,
    body,
  };
};

/** The class of a ledger parked on `parked`, answered by `bodies`, its pull request as `forge` reads it. */
async function classify(
  parked: ParkedItem[],
  bodies: string[],
  forge?: Parameters<typeof classifyLedger>[4],
) {
  const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, { parked });
  const park = await readPark(
    7,
    ledger,
    SLUG,
    bodies.map((body) => answer(body)),
  );
  return classifyLedger(ledger, NOW, WINDOW, park, forge);
}

describe("the answers a park's reading hands on", () => {
  it("names the items that were answered, with who said what, while another waits", async () => {
    const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, {
      parked: [ordinary, divergence],
    });
    const said = answer("answer retry-budget: three attempts");
    const read = await readPark(7, ledger, SLUG, [said]);
    if (read === undefined || "unreadable" in read)
      throw new Error("the park did not read");
    expect(read.waiting).toEqual([`finding ${DIVERGENCE_PARK}`]);
    expect(read.answeredParks).toEqual([
      {
        key: "retry-budget",
        parkedAt: PARKED_AT,
        answers: [
          {
            author: "a-maintainer",
            at: said.created_at,
            url: said.html_url,
            free: true,
          },
        ],
      },
    ]);
  });
});

const HEAD = "a".repeat(40);
const conflicting = (base: string, head = HEAD) => ({
  head,
  mergeable: "CONFLICTING",
  base: { oid: base },
});

describe("a circuit park answered to keep the drive stopped", () => {
  it.each([
    ["Finish by hand", `answer ${DIVERGENCE_PARK}: choose Finish by hand`],
    [
      "Re-scope or close",
      `answer ${DIVERGENCE_PARK}: choose Re-scope or close`,
    ],
    ["a free answer", `answer ${DIVERGENCE_PARK}: I will settle these myself`],
  ])(
    "is stopped by a person on a divergence-stop answered %s",
    async (choice, body) => {
      const placed = await classify([divergence], [body]);
      expect(placed.class).toBe("stopped-by-person");
      expect(placed.why).toContain(DIVERGENCE_PARK);
      expect(placed.why).toContain(choice);
    },
  );

  it("is stopped by a person on a round-ceiling answer that does not choose the override", async () => {
    const placed = await classify(
      [ceiling],
      [`answer ${ROUND_CEILING_PARK}: choose Finish by hand`],
    );
    expect(placed.class).toBe("stopped-by-person");
    expect(placed.why).toContain(ROUND_CEILING_PARK);
    expect(placed.why).toContain("Finish by hand");
  });

  it("records the observed answer without re-arming, including after closure", async () => {
    const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, {
      parked: [divergence],
    });
    const park = await readPark(7, ledger, SLUG, [
      answer(`answer ${DIVERGENCE_PARK}: choose Finish by hand`),
    ]);
    expect(park).toMatchObject({
      observedReceipts: [{ key: DIVERGENCE_PARK }],
    });
    const observed =
      park !== undefined && "unreadable" in park === false
        ? (park.observedReceipts ?? [])
        : [];
    const outcomes = parkOutcomes(
      [
        {
          slug: SLUG,
          owner: true,
          open: [],
          drives: [],
          finalParks: [
            {
              number: 7,
              parks: ledgerParks(ledger, observed),
            },
          ],
        },
      ],
      {},
      "2026-10-30T23:00:00Z",
    );
    expect(outcomes.rows.map((row) => row.event)).toEqual(["park-answered"]);
  });

  it("records every circuit answer that keeps a closed drive stopped", async () => {
    const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, {
      parked: [divergence, ceiling],
    });
    const park = await readPark(7, ledger, SLUG, [
      answer(`answer ${DIVERGENCE_PARK}: choose Finish by hand`),
      answer(`answer ${ROUND_CEILING_PARK}: choose Finish by hand`),
    ]);
    expect(park).toMatchObject({
      observedReceipts: [{ key: DIVERGENCE_PARK }, { key: ROUND_CEILING_PARK }],
    });
  });

  it("timestamps each observed receipt with its own stopping answer", async () => {
    const ledger = stoppedLedger(7, DRIVE_EXIT.HITL_PARKED, {
      parked: [divergence, ceiling],
    });
    const park = await readPark(7, ledger, SLUG, [
      answer(
        `answer ${DIVERGENCE_PARK}: choose Finish by hand`,
        "2026-10-30T22:00:00Z",
      ),
      answer(
        `answer ${ROUND_CEILING_PARK}: choose Finish by hand`,
        "2026-10-30T23:00:00Z",
      ),
    ]);
    expect(park).toMatchObject({
      observedReceipts: [
        { key: DIVERGENCE_PARK, resolvedAt: "2026-10-30T22:00:00Z" },
        { key: ROUND_CEILING_PARK, resolvedAt: "2026-10-30T23:00:00Z" },
      ],
    });
  });

  it("keeps the drive stopped beside an answered ordinary park", async () => {
    const placed = await classify(
      [ordinary, divergence],
      [
        `answer ${ordinary.key}: Keep three retries.`,
        `answer ${DIVERGENCE_PARK}: choose Finish by hand`,
      ],
    );
    expect(placed.class).toBe("stopped-by-person");
  });

  it("keeps the drive stopped beside an unanswered ordinary park", async () => {
    const placed = await classify(
      [ordinary, divergence],
      [`answer ${DIVERGENCE_PARK}: choose Finish by hand`],
      conflicting("b".repeat(40)),
    );
    expect(placed.class).toBe("stopped-by-person");
  });

  it("keeps the drive stopped beside an override answer to the round ceiling", async () => {
    const placed = await classify(
      [ceiling, divergence],
      [
        `answer ${ROUND_CEILING_PARK}: choose Allow one more budget`,
        `answer ${DIVERGENCE_PARK}: choose Finish by hand`,
      ],
    );
    expect(placed.class).toBe("stopped-by-person");
    expect(placed.why).toContain(DIVERGENCE_PARK);
  });
});

describe("a circuit park answered to drive on", () => {
  it("re-arms a divergence-stop answered Continue driving", async () => {
    const placed = await classify(
      [divergence],
      [`answer ${DIVERGENCE_PARK}: choose Continue driving`],
    );
    expect(placed.class).toBe("re-armable");
  });

  it("re-arms a round-ceiling answered with the override", async () => {
    const placed = await classify(
      [ceiling],
      [`answer ${ROUND_CEILING_PARK}: choose Allow one more budget`],
    );
    expect(placed.class).toBe("re-armable");
  });

  it("re-arms an ordinary park every item of which is answered", async () => {
    const placed = await classify(
      [ordinary],
      [`answer ${ordinary.key}: Keep three retries.`],
    );
    expect(placed.class).toBe("re-armable");
  });
});

describe("a circuit park on a pull request that conflicts with its base", () => {
  for (const park of [ceiling, divergence])
    it(`is parked, not re-driven, while ${park.key} waits, whichever head its base or the pull request moves to`, async () => {
      for (const forge of [
        conflicting("c".repeat(40)),
        conflicting("d".repeat(40)),
        conflicting("d".repeat(40), "e".repeat(40)),
      ]) {
        const placed = await classify([park], [], forge);
        expect(placed.class).toBe("parked");
        expect(placed.stale).toBeUndefined();
        expect(placed.why).toContain(
          `its pull request conflicts with its base, which the drive settles once the ${park.key} park is answered`,
        );
      }
    });

  it("is parked while it waits beside an ordinary park", async () => {
    const placed = await classify(
      [ordinary, ceiling],
      [],
      conflicting("c".repeat(40)),
    );
    expect(placed.class).toBe("parked");
  });

  it("re-arms once the park is answered with the option that drives on", async () => {
    for (const [park, body] of [
      [ceiling, `answer ${ROUND_CEILING_PARK}: choose Allow one more budget`],
      [divergence, `answer ${DIVERGENCE_PARK}: choose Continue driving`],
    ] as const) {
      const placed = await classify(
        [park],
        [body],
        conflicting("c".repeat(40)),
      );
      expect(placed.class).toBe("re-armable");
    }
  });

  it("re-drives an ordinary park once for its head", async () => {
    const placed = await classify([ordinary], [], conflicting("c".repeat(40)));
    expect(placed.class).toBe("stale");
    expect(placed.stale?.change).toBe(`head ${HEAD}, parked on a conflict`);
  });
});
