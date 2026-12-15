import { describe, expect, it } from "bun:test";
import type {
  LineAccount,
  LineQueued,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import type {
  CapacitySnapshot,
  StageAnatomy,
} from "../../plugin/shared/capacity/snapshot.ts";
import {
  bottlenecks,
  briefsLabel,
  flatRateCount,
  fleetSlots,
  frontierShare,
  queuedStage,
  stageShare,
} from "./capacity-overview.ts";

const NOW = Date.parse("2026-11-03T16:47:30.000Z");
const HOUR = 3_600_000;

type AccountFields = Omit<Partial<LineAccount>, "weight" | "workerHeld"> & {
  name: string;
  /** A lease the test leaves unread: the type allows `undefined` only by leaving it out. */
  workerHeld?: number | undefined;
  weight?: LineAccount["weight"] | undefined;
};

function account(fields: AccountFields): LineAccount {
  const built: Record<string, unknown> = {
    vendor: "claude",
    cap: 2,
    held: 0,
    dispatchHeld: 0,
    workerHeld: 0,
    wall: null,
    wallUnrecorded: false,
    notAdmitted: null,
    weight: { configured: 100, effective: 100, reason: "default weight" },
    ...fields,
  };
  // A field the test leaves out is absent from the account, not present as
  // `undefined`, so an unread lease reads as one no snapshot carries.
  for (const [key, value] of Object.entries(built))
    if (value === undefined) delete built[key];
  return built as unknown as LineAccount;
}

function queued(fields: Partial<LineQueued>): LineQueued {
  return {
    source: "merged",
    group: "followup-held",
    repo: "example-org/api",
    target: "PR #12",
    pr: 12,
    item: null,
    url: null,
    title: "Retry the webhook",
    why: "waits on a person",
    stale: false,
    assignedBy: null,
    hold: null,
    launch: null,
    ...fields,
  };
}

function lineOf(
  accounts: LineAccount[],
  queue: LineQueued[] = [],
): LineSnapshot {
  return { accounts, queue } as unknown as LineSnapshot;
}

const tokens = (
  uncached: number,
  cacheWrite: number,
  cacheRead: number,
  output: number,
  reasoning = 0,
) => ({ uncached, cacheWrite, cacheRead, output, reasoning });

const cleanUnread: CapacitySnapshot["unread"] = {
  receipts: 0,
  launchRecords: 0,
  startupRows: 0,
  sessionFiles: 0,
};

function stage(
  fields: Partial<StageAnatomy> & { stage: string },
): StageAnatomy {
  return {
    launches: 1,
    sessions: 1,
    launchesWithoutUsage: 0,
    tokens: tokens(0, 0, 0, 0),
    cacheHitPct: null,
    models: [],
    ...fields,
  } as StageAnatomy;
}

describe("the fleet's slots", () => {
  it("sums the slots held and the caps, with a worker no lease read as unknown", () => {
    expect(
      fleetSlots([
        account({ name: "a", dispatchHeld: 2, workerHeld: 1, cap: 6 }),
        account({ name: "b", dispatchHeld: 1, workerHeld: 2, cap: 4 }),
      ]),
    ).toEqual({ dispatch: 3, worker: 3, cap: 10 });
    expect(
      fleetSlots([
        account({ name: "a", dispatchHeld: 1, workerHeld: 2, cap: 4 }),
        account({ name: "b", dispatchHeld: 1, workerHeld: undefined, cap: 3 }),
      ]),
    ).toEqual({ dispatch: 2, worker: null, cap: 7 });
  });
});

describe("the frontier token share", () => {
  it("counts the strategic and judgment tokens over every stage's tokens", () => {
    expect(
      frontierShare(
        [
          stage({
            stage: "pickup",
            tokens: tokens(100, 0, 0, 0),
            models: [
              {
                model: "gpt-5.4",
                tier: "strategic",
                tokens: tokens(60, 0, 0, 0),
                sharePct: 60,
              },
              {
                model: "claude-sonnet-4-6",
                tier: "execution",
                tokens: tokens(40, 0, 0, 0),
                sharePct: 40,
              },
            ],
          }),
          stage({
            stage: "followup",
            tokens: tokens(100, 0, 0, 0),
            models: [
              {
                model: "claude-fable-5-1",
                tier: "judgment",
                tokens: tokens(50, 0, 0, 0),
                sharePct: 50,
              },
            ],
          }),
        ],
        cleanUnread,
      ),
    ).toEqual({ percent: 55, tokens: 200, partial: false });
  });

  it("leaves the share unknown when no token was read, keeping zero distinct from unknown", () => {
    expect(frontierShare([], cleanUnread)).toEqual({
      percent: null,
      tokens: null,
      partial: false,
    });
    expect(
      frontierShare(
        [stage({ stage: "pickup", tokens: tokens(0, 0, 0, 0) })],
        cleanUnread,
      ),
    ).toEqual({ percent: null, tokens: null, partial: false });
    expect(
      frontierShare(
        [
          stage({
            stage: "pickup",
            tokens: tokens(0, 0, 0, 0),
            models: [
              {
                model: "gpt-5.4",
                tier: "strategic",
                tokens: tokens(0, 0, 0, 0),
                sharePct: 0,
              },
            ],
          }),
          stage({
            stage: "rearm",
            tokens: tokens(10, 0, 0, 0),
            models: [
              {
                model: "gpt-5.4",
                tier: "strategic",
                tokens: tokens(10, 0, 0, 0),
                sharePct: 100,
              },
            ],
          }),
        ],
        cleanUnread,
      ),
    ).toEqual({ percent: 100, tokens: 10, partial: false });
  });

  it("says the share is of the tokens read when usage was left unread", () => {
    expect(
      frontierShare(
        [stage({ stage: "pickup", launchesWithoutUsage: 2 })],
        cleanUnread,
      ).partial,
    ).toBe(true);
    expect(
      frontierShare([], { ...cleanUnread, launchRecords: 1 }).partial,
    ).toBe(true);
    expect(frontierShare([], { ...cleanUnread, sessionFiles: 1 }).partial).toBe(
      true,
    );
  });
});

describe("a stage's bar", () => {
  it("splits the stage's tokens between frontier and other models", () => {
    expect(
      stageShare(
        stage({
          stage: "pickup",
          tokens: tokens(100, 0, 0, 0),
          models: [
            {
              model: "gpt-5.4",
              tier: "strategic",
              tokens: tokens(30, 0, 0, 0),
              sharePct: 30,
            },
            {
              model: "claude-sonnet-4-6",
              tier: "execution",
              tokens: tokens(70, 0, 0, 0),
              sharePct: 70,
            },
          ],
        }),
      ),
    ).toEqual({
      frontierPct: 30,
      otherPct: 70,
      tokens: 100,
      partial: false,
      empty: false,
    });
  });

  it("says so for a stage with no token, and that its usage was left unread", () => {
    expect(stageShare(stage({ stage: "rearm" }))).toEqual({
      frontierPct: 0,
      otherPct: 0,
      tokens: 0,
      partial: false,
      empty: true,
    });
    expect(
      stageShare(stage({ stage: "rearm", launchesWithoutUsage: 1 })),
    ).toMatchObject({ partial: true });
  });
});

describe("the worker briefs a tile names", () => {
  it("says none, unreadable, a count, or a floor of it", () => {
    expect(briefsLabel(undefined)).toBe("None recorded");
    expect(briefsLabel({ telemetry: "unreadable" })).toBe("Unreadable");
    const totals = {
      briefs: 4,
      outcomes: { ok: 4, blocked: 0, failed: 0, timeout: 0, refused: 0 },
      usage: { complete: 4, partial: 0, unavailable: 0 },
      tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 5 },
      costMicros: 100,
      pricedBriefs: 4,
      wallMs: 1_000,
    };
    const read = (fields: Record<string, unknown>) =>
      ({
        telemetry: "read",
        total: totals,
        roles: [],
        models: [],
        recordsLeftOut: 0,
        ...fields,
      }) as unknown as Parameters<typeof briefsLabel>[0];
    expect(briefsLabel(read({}))).toBe("4 briefs");
    expect(briefsLabel(read({ recordsLeftOut: 2 }))).toBe("At least 4 briefs");
    expect(
      briefsLabel(
        read({
          total: {
            ...totals,
            usage: { complete: 4, partial: 0, unavailable: 1 },
          },
        }),
      ),
    ).toBe("At least 4 briefs");
    expect(briefsLabel(read({ total: { ...totals, briefs: 1 } }))).toBe(
      "1 brief",
    );
  });
});

describe("the flat-rate accounts", () => {
  it("counts them against every account", () => {
    expect(
      flatRateCount([
        account({ name: "a", billing: "flat-rate" }),
        account({ name: "b", billing: "flat-rate" }),
        account({ name: "c", billing: "pay-per-token" }),
        account({ name: "d", billing: "subscription" }),
        account({ name: "e" }),
        account({ name: "f", billing: "subscription" }),
      ]),
    ).toBe("2 of 6 accounts flat-rate");
  });
});

describe("a queued target's stage", () => {
  it("reads the stage its record names, else its source's own stage, and nothing for a hold that names none", () => {
    // A stage a hold's record repeats wins over what its source alone says.
    expect(
      queuedStage(queued({ source: "held", group: "held", stage: "rearm" })),
    ).toBe("rearm");
    expect(queuedStage(queued({ source: "re-armable", group: "starts" }))).toBe(
      "rearm",
    );
    // A person's drive label asks for a re-arm, not a pickup.
    expect(queuedStage(queued({ source: "label drive", group: "held" }))).toBe(
      "rearm",
    );
    expect(queuedStage(queued({ source: "merged", group: "starts" }))).toBe(
      "followup",
    );
    expect(
      queuedStage(queued({ source: "held", group: "followup-held" })),
    ).toBe("followup");
    expect(queuedStage(queued({ source: "assigned", group: "never" }))).toBe(
      "pickup",
    );
    // A hold that does not repeat the stage it kept off names none: it is
    // unknown, never guessed to be a pickup.
    expect(queuedStage(queued({ source: "held", group: "held" }))).toBeNull();
  });
});

describe("the zero-account-stage bottleneck", () => {
  it("calls out a queued stage no eligible account serves", () => {
    expect(
      bottlenecks(
        lineOf(
          [
            account({ name: "a", stages: ["pickup"] }),
            account({ name: "b", stages: ["pickup"] }),
          ],
          [queued({})],
        ),
        NOW,
      ),
    ).toEqual([{ stage: "followup", repo: "example-org/api", count: 1 }]);
  });

  it("gathers the queued count by stage and repository", () => {
    // The account serves pickups alone, so a queued pickup still starts and
    // only re-arms and follow-ups wait.
    expect(
      bottlenecks(
        lineOf(
          [account({ name: "a", stages: ["pickup"] })],
          [
            queued({ pr: 12 }),
            queued({ pr: 13 }),
            queued({ pr: 14, repo: "example-org/web" }),
            queued({ source: "held", group: "held", pr: 15 }),
            queued({ source: "held", group: "held", pr: 17, stage: "rearm" }),
            queued({ source: "re-armable", group: "starts", pr: 16 }),
          ],
        ),
        NOW,
      ),
    ).toEqual([
      { stage: "followup", repo: "example-org/api", count: 2 },
      { stage: "rearm", repo: "example-org/api", count: 2 },
      { stage: "followup", repo: "example-org/web", count: 1 },
    ]);
  });

  it("keeps quiet when an account serves the stage, and calls out every named stage with no account at all", () => {
    expect(
      bottlenecks(
        lineOf([account({ name: "a", stages: ["followup"] })], [queued({})]),
        NOW,
      ),
    ).toEqual([]);
    expect(bottlenecks(lineOf([], [queued({})]), NOW)).toEqual([
      { stage: "followup", repo: "example-org/api", count: 1 },
    ]);
  });

  it("counts out an account behind a wall, unrecorded or not admitted, and one whose weight no snapshot carries as admitted", () => {
    for (const excluded of [
      { wall: { resetAt: new Date(NOW + HOUR).toISOString(), source: "x" } },
      { wallUnrecorded: true },
      { notAdmitted: "The routing weight is zero." },
      { weight: { configured: 0, effective: 0, reason: "paused" } },
    ])
      expect({
        excluded,
        found: bottlenecks(
          lineOf([account({ name: "a", ...excluded })], [queued({})]),
          NOW,
        ),
      }).toMatchObject({
        found: [{ stage: "followup", repo: "example-org/api", count: 1 }],
      });
    expect(
      bottlenecks(
        lineOf(
          [
            account({
              name: "a",
              wall: {
                resetAt: new Date(NOW - HOUR).toISOString(),
                source: "x",
              },
            }),
          ],
          [queued({})],
        ),
        NOW,
      ),
    ).toEqual([]);
    // A snapshot written before host-local weights takes the default 100, so
    // its account still starts the queued work.
    expect(
      bottlenecks(
        lineOf([account({ name: "a", weight: undefined })], [queued({})]),
        NOW,
      ),
    ).toEqual([]);
    // A weight recorded as unreadable leaves admission closed.
    expect(
      bottlenecks(
        lineOf(
          [
            account({
              name: "a",
              weight: { configured: null, effective: 40, reason: "unrecorded" },
            }),
          ],
          [queued({})],
        ),
        NOW,
      ),
    ).toEqual([{ stage: "followup", repo: "example-org/api", count: 1 }]);
  });
});
