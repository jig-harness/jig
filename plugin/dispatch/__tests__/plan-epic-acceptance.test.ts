import { expect, it } from "bun:test";
import {
  encodeEpicAcceptanceMeta,
  epicDescHash,
  type EpicVerdict,
} from "../../shared/epic-closure.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { readAcceptanceComments } from "../lib/epic-acceptance-decision.ts";
import { planEpicAcceptances } from "../lib/plan-epic-acceptance.ts";
import type { EpicAcceptanceInspection } from "../lib/sources/epic-acceptance-inspection.ts";
import type { OpenedRepo } from "../lib/tick-observe.ts";
import type { Tracked } from "../lib/tick-tracker.ts";
import type { RepoReport } from "../lib/types.ts";
import { issue } from "./served-fixtures.ts";

const START = parseMs("2026-12-01T10:00:00Z");
const BINDING = {
  childWatermark: epicDescHash("children"),
  epicDescHash: epicDescHash("description"),
};

function verdict(kind: EpicVerdict): CommentFact {
  const at = isoFromMs(START);
  const meta = encodeEpicAcceptanceMeta(
    { key: "#8", writer: { host: epicDescHash("host") }, at },
    {
      ...BINDING,
      verdict: kind,
      baseHead: "1".repeat(40),
      children: {
        completed: ["#9"],
        abandoned: [],
        open: ["#10", "#11"],
        personTails: ["#10"],
        ordinaryTails: ["#11"],
      },
      statusEntries: {
        plan: { path: "plan.md", heading: "4.", present: true },
        roadmap: null,
      },
      manualOps: false,
    },
  );
  return {
    id: "1",
    url: "https://example.test/report",
    body: `${meta}\n<!-- epic-acceptance-verdict: ${kind} -->`,
    createdAt: at,
    trusted: true,
    authorRepositoryWriter: true,
  };
}

function planned(
  comments: CommentFact[],
  given: {
    stale?: true;
    stages?: string[];
    owner?: boolean;
    trusted?: boolean | null;
  } = {},
) {
  const reading = readAcceptanceComments("#8", comments, { nowMs: START });
  if (!reading.ok) throw new Error(reading.failure.reason);
  const report = { actions: [], unplaced: [] } as unknown as RepoReport;
  const {
    stale,
    stages = ["epic-accept"],
    owner = true,
    trusted = true,
  } = given;
  planEpicAcceptances(
    { report, owner, stages: new Set(stages) } as OpenedRepo,
    {
      epicAcceptances: [
        {
          issue: issue("#8", ["epic"]),
          binding: BINDING,
          comments: reading.value,
          trusted,
          ...(stale === undefined ? {} : { stale }),
        } as EpicAcceptanceInspection,
      ],
    } as Tracked,
    START + 1000,
  );
  return report;
}

it("asks a person to authorize closing on a clean acceptance", () => {
  const { actions, unplaced } = planned([verdict("ACCEPT")]);
  expect(actions).toEqual([]);
  expect(unplaced).toMatchObject([
    {
      target: "#8",
      cause: "epic-acceptance-ready",
      url: "https://example.test/report",
    },
  ]);
  expect(unplaced[0]?.reason).toContain("--close-accepted");
  expect(unplaced[0]?.reason).toContain("plan.md (4.) still lists the epic");
});

it("names the tails to extract and never the closing command on an acceptance with follow-ups", () => {
  const [need] = planned([verdict("ACCEPT-WITH-FOLLOWUPS")]).unplaced;
  expect(need?.cause).toBe("epic-acceptance-followups");
  expect(need?.reason).toContain("--settle-followups");
  expect(need?.reason).toContain("Extract #10, #11.");
  expect(need?.reason).not.toContain("--close-accepted");
});

it("starts nothing after a rejection", () => {
  const { actions, unplaced } = planned([verdict("REJECT")]);
  expect(actions).toEqual([]);
  expect(unplaced).toMatchObject([{ cause: "epic-acceptance-rejected" }]);
});

it("starts a pass only from a current reading on the owner with the stage enabled", () => {
  expect(planned([]).actions).toMatchObject([
    { stage: "epic-accept", target: "#8", evidence: BINDING },
  ]);
  const waiting = planned([], { stale: true });
  expect(waiting.actions).toEqual([]);
  expect(waiting.unplaced).toEqual([]);
  const asked = planned([], { stages: [] });
  expect(asked.actions).toEqual([]);
  expect(asked.unplaced).toMatchObject([
    {
      cause: "epic-acceptance-needed",
      reason: expect.stringContaining("/jig:accept-epic #8"),
    },
  ]);
});

it("leaves the pass to the owner and still shows a person the verdict on another host", () => {
  const replica = { owner: false };
  expect(planned([], replica)).toMatchObject({ actions: [], unplaced: [] });
  expect(planned([verdict("REJECT")], replica).unplaced).toMatchObject([
    { cause: "epic-acceptance-rejected" },
  ]);
});

it("asks a person about an epic no writer assigned instead of starting its pass", () => {
  for (const given of [
    { trusted: false },
    { trusted: false, stale: true },
  ] as const) {
    const { actions, unplaced } = planned([], given);
    expect(actions).toEqual([]);
    expect(unplaced).toMatchObject([
      {
        cause: "epic-acceptance-needed",
        reason: expect.stringContaining("no repository writer"),
      },
    ]);
  }
  // Who assigned it did not read, so nothing is known yet.
  expect(planned([], { trusted: null })).toMatchObject({
    actions: [],
    unplaced: [],
  });
});

it("keeps a person's need while only an older reading is at hand", () => {
  expect(planned([verdict("ACCEPT")], { stale: true }).unplaced).toMatchObject([
    { cause: "epic-acceptance-ready" },
  ]);
});
