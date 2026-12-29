// Scope: a newly marked issue in a large Linear team is offered within one
// listing interval, wherever the listing stands when it is marked.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  makeIssue,
  openLinearHub,
  PICKUP_LABEL,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";
import {
  issueId,
  item,
  PASS_MS,
  seed,
  updatedAt,
} from "./hub-linear-listing-fixture.ts";

const TEAM_SIZE = 3_000;
// The 3,000-issue cases' wall-clock bound comes from their work. Each does at
// most one listing interval of one-second fake-clock steps (PASS_MS / 1,000)
// and a few network settles, the same from 600 to 12,000 seeded issues. That
// work took 3.4-5.4 s with a whole CPU, 12-15 s with a quarter of one and
// 37-48 s with a tenth (systemd CPUQuota); a loaded CI runner took 60.5 s,
// about a twelfth. The bound is the slowest of those runs with a margin of 3.
// A case that outgrows the pinned work must be measured again before the
// bound moves.
const CASE_STEPS = PASS_MS / 1_000;
const CASE_SETTLES = 10;
const CASE_WORK_MS = 60_500;
const CASE_MARGIN = 3;
const CASE_MS = CASE_WORK_MS * CASE_MARGIN;
// Bun's own timeout comes after the case's deadline, so a slow run reports
// how far the listing got instead of only timing out.
const CASE_TIMEOUT_MS = CASE_MS + 30_000;

test.each(["during the first listing", "between listing passes"])(
  "offers a newly marked issue %s in a 3,000-issue team",
  async (timing) => {
    const untilMs = performance.now() + CASE_MS;
    let duringListing: (() => void) | undefined;
    await using env = await openLinearHub({
      linearPickupLabel: PICKUP_LABEL,
      pageSize: 50,
      overrideLinear({ operation, variables }) {
        if (
          operation === "JigLinearOpenIssues" &&
          variables.cursor === "page-50"
        ) {
          duringListing?.();
          duringListing = undefined;
        }
        return undefined;
      },
    });
    const { clock, feed, hub, intake, linearServer } = env;
    seed(env, TEAM_SIZE);
    const id = issueId(TEAM_SIZE - 1);
    const mark = () => {
      expect(item(env, id)).toBeUndefined();
      linearServer.issues.set(id, makeIssue(id, { updatedAt: updatedAt(env) }));
    };
    if (timing === "during the first listing") duringListing = mark;

    await using _running = intake.start();
    await env.pass(
      () =>
        linearServer.requests.some(
          ({ operation }) => operation === "JigLinearOpenIssues",
        ),
      undefined,
      { untilMs },
    );
    expect(env.defects).toEqual([]);
    if (timing === "between listing passes") mark();
    else expect(duringListing).toBeUndefined();
    await env.pass(
      () => item(env, id)?.labels.includes(PICKUP_LABEL) === true,
      2 * PASS_MS,
      { untilMs },
    );
    expect(env.work().steps).toBeLessThanOrEqual(CASE_STEPS);
    expect(env.work().settles).toBeLessThanOrEqual(CASE_SETTLES);

    const source = intake.issues;
    if (!source) throw new Error("Missing issues source");
    const evaluation = AbortSignal.timeout(
      Math.max(0, untilMs - performance.now()),
    );
    const next = await createPickups({
      storage: hub.hub,
      clock,
      random: randomBytes,
      source,
      inTurn: (run) => run(),
    }).evaluate(evaluation);
    // An evaluation cut short returns null, and so can one that finished with
    // nothing to do: the aborted signal names the first, and the offer
    // assertion catches the second.
    expect(
      next === null && evaluation.aborted,
      "the pickups evaluation was cut short at the case deadline",
    ).toBe(false);
    expect((await feed.poll(null)).events).toMatchObject([
      {
        kind: "work.offered",
        payload: { workId: `issue:${WORKSPACE}:${TEAM}:${id}` },
      },
    ]);
  },
  CASE_TIMEOUT_MS,
);
