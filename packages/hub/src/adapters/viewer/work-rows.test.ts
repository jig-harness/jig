// Scope: a row keeps why a taken-over pull request holds its repair place.
import { expect, test } from "bun:test";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { WorkItem } from "../../storage/index.ts";
import { standInRefusal, standInStep } from "../../storage/launch-payer.ts";
import { workRows } from "./work-rows.ts";

const PLACE = "Its due repair round holds one of the repair places.";
const rows = workRows({
  storage: {
    linkedItems: () => ({ links: [], unseenBlocker: false, published: [] }),
  } as never,
  repositories: [{ repositoryId: "1", repoId: "sample/widgets" }] as never,
});
const access = {
  repositories: ["sample/widgets"],
  visibleHostIds: [],
  capabilities: ["work.read"],
  fleetScope: "all",
} as unknown as ViewerAccess;

const holder = (more: Partial<WorkItem>) =>
  ({
    workId: "pull:forge:1:7",
    item: {
      kind: "pull",
      partition: "repo:forge:1",
      repositoryId: "1",
      state: "open",
      presence: {},
      title: "Widgets",
      prNumber: 7,
      labels: [],
      requestedReviewers: [],
      evidenceRevision: 1,
      verification: "current",
    },
    open: true,
    changedAtMs: 0,
    controls: [],
    repair: { rounds: 1, decision: { kind: "round" }, place: "round" },
    ...more,
  }) as unknown as WorkItem;

test("a holder whose read went unanswered still says why it holds its place", () => {
  const row = rows.rowOf(
    holder({
      pullJudgment: {
        reasons: [],
        unansweredSinceMs: 0,
        unansweredAtMs: 0,
      } as never,
    }),
    access,
    1,
  );
  expect(row?.reason).toBe(
    `The forge gave no answer. Last asked 1970-01-01 00:00 UTC. ${PLACE}`,
  );
});

test("an unread pull request says since when and when the next try is due", () => {
  const reasonOf = (nextAtMs: number | null) =>
    rows.rowOf(
      holder({
        repair: {
          rounds: 1,
          decision: { kind: "wait", reason: "evidence" },
          place: "read",
        },
        pullJudgment: {
          reasons: [],
          unansweredSinceMs: 0,
          unansweredAtMs: 0,
          notRead: { sinceMs: 60_000, nextAtMs },
        } as never,
      }),
      access,
      1,
    )?.reason;
  const reason = reasonOf(3_600_000);
  expect(reason).toStartWith(
    "The forge gave no answer. Last asked 1970-01-01 00:00 UTC. Jig has not read the pull request since 1970-01-01 00:01 UTC. The next try is due after 1970-01-01 01:00 UTC. ",
  );
  // The contract's own limit on the text of a row.
  expect(reason?.length).toBeLessThanOrEqual(256);
  expect(reasonOf(null)).toContain("The next try is due soon.");
});

test("a holder keeps its place sentence when its other sentences fill the row", () => {
  const row = rows.rowOf(
    holder({
      lastDecline: "policy-refused",
      repair: {
        rounds: 1,
        decision: { kind: "wait", reason: "unrelated-check" },
        place: "read",
      },
    }),
    access,
    1,
  );
  expect(row?.reason).toContain(
    "Its recent wait for the next round holds one of the repair places.",
  );
  expect(row?.reason?.length).toBeLessThanOrEqual(256);
});

const RED_BASE =
  "The failed check also fails on the base branch and did not pass there in time, so a person takes over.";
const expiredReason = (
  reasons: readonly string[],
  more: object,
  judged: object,
) =>
  rows.rowOf(
    holder({
      repair: {
        rounds: 1,
        decision: {
          kind: "person",
          reason: "wait-expired",
          waitingFor: "base-red",
          deadlineAtMs: 0,
          baseBranch: "main",
          checks: [],
        },
        ...more,
      } as never,
      pullJudgment: { reasons, ...judged } as never,
    }),
    access,
    1,
  )?.reason ?? "";

test.each([
  { also: "nothing more", more: {}, judged: {} },
  {
    also: "a skipped comment and a held place",
    more: { reviewPermissionSkipped: true, place: "checks" },
    judged: {},
  },
  {
    also: "reads that fail",
    more: { reviewPermissionSkipped: true },
    judged: { notRead: { sinceMs: 0, nextAtMs: 60_000 } },
  },
])(
  "a second wait for a person is never left out behind the red base: $also",
  ({ more, judged }) => {
    const reason = expiredReason(
      ["check-failed", "human-gate", "changes-requested"],
      more,
      judged,
    );
    expect(reason.length).toBeLessThanOrEqual(256);
    // Without room for all of it, the row does not claim to wait for the base.
    if (reason.includes(RED_BASE))
      expect(reason).toStartWith(
        `${RED_BASE} Waiting for a person’s decision. Waiting for requested changes.`,
      );
    const one = expiredReason(
      ["check-failed", "changes-requested"],
      more,
      judged,
    );
    expect(one).toStartWith(`${RED_BASE} Waiting for requested changes.`);
    expect(expiredReason(["check-failed"], more, judged)).toStartWith(RED_BASE);
  },
);

test("another expired wait keeps its sentence when a second wait has no room", () => {
  const reason = expiredReason(
    ["checks", "changes-requested"],
    {
      decision: {
        kind: "person",
        reason: "wait-expired",
        waitingFor: "checks",
        deadlineAtMs: 0,
      },
      place: "checks",
    },
    { notRead: { sinceMs: 0, nextAtMs: 60_000 } },
  );
  expect(reason).toStartWith("The checks did not finish in time, ");
  expect(reason.length).toBeLessThanOrEqual(256);
});

const BY_HAND = "Jig does not start it by itself. Choose Dispatch to start it.";
const idleIssue = (more: Partial<WorkItem>) =>
  rows.rowOf(
    {
      ...holder({ startsByHand: true, ...more }),
      workId: "issue:forge:1:7",
      item: {
        ...holder({}).item,
        kind: "issue",
        partition: "tracker:forge",
        prNumber: null,
      },
      repair: undefined,
    } as unknown as WorkItem,
    access,
    1,
  )?.reason;

test("an issue with a rest or an asked retry has one sentence about what starts it", () => {
  expect(idleIssue({})).toContain(BY_HAND);
  expect(
    idleIssue({
      askedRetry: { askedAtMs: 0, linked: [], covering: [] } as never,
    }),
  ).not.toContain(BY_HAND);
  const rest = idleIssue({
    settled: {
      prNumber: 8,
      settlement: { outcome: "merged", mergeSha: "a".repeat(40) },
      followup: "done",
      restWanted: true,
    } as never,
  });
  expect(rest).toContain("Choose Dispatch to start it.");
  expect(rest).not.toContain(BY_HAND);
});

test.each([
  { names: "short", length: 5, told: true },
  { names: "the longest", length: 64, told: false },
])(
  "a stand-in that waits leaves out only what to do, with $names account names",
  ({ length, told }) => {
    const [birch, cedar] = ["b".repeat(length), "c".repeat(length)];
    const { reason } = standInRefusal(birch, cedar);
    const [step = ""] = standInStep(reason);
    expect(step).toStartWith(`If ${cedar} is no longer used, `);
    const row = rows.rowOf(
      holder({
        repair: undefined,
        attempt: {
          number: 1,
          hostId: "host",
          terminal: "released:runner-budget-exhausted",
          releasedBeforeStart: true,
          payerRefusal: reason,
        },
      } as never),
      { ...access, visibleHostIds: ["host"] },
      1,
    );
    expect(row?.reason).toContain(` did not start: a${reason.slice(1)}.`);
    expect(row?.reason?.includes(step)).toBe(told);
    expect(row?.reason?.length).toBeLessThanOrEqual(256);
  },
);

test("an offer whose runners wait for an own account says once what to do", () => {
  const { reason } = standInRefusal("B", "C");
  const step =
    "If C is no longer used, the administrator takes it out of Jig's setting payer.";
  const reasonOf = (payerRefusal: string, visibleHostIds = ["host"]) =>
    rows.rowOf(
      holder({
        repair: undefined,
        offeredUntilMs: 1_800_000_300_000,
        offeredTo: {
          hostId: "host",
          unplaced: `x: ${payerRefusal}.`,
          skipped: ["x", "y"].map((name) => ({
            name,
            untilMs: 1,
            payerRefusal,
          })),
        },
      } as never),
      { ...access, visibleHostIds },
      1,
    )?.reason;
  expect(reasonOf(reason)).toEndWith(` x: ${reason}. ${step}`);
  // Only the administrator ends this one, and it says so itself.
  expect(reasonOf("Account B may not pay")).not.toContain("administrator");
  expect(reasonOf(reason, [])).not.toContain("account");
});

test("somebody of a team reads that an account may not pay, and names no account", () => {
  const { reason: payerRefusal } = standInRefusal("Birch", "Cedar");
  const reasonFor = (
    fleetScope: string,
    attempt: object,
    offeredTo: object = {},
  ) =>
    rows.rowOf(
      holder({
        repair: undefined,
        offeredUntilMs: 1_800_000_300_000,
        offeredTo: { hostId: "host", skipped: [], ...offeredTo },
        attempt: { number: 1, hostId: "host", ...attempt },
      } as never),
      { ...access, visibleHostIds: ["host"], fleetScope } as ViewerAccess,
      1,
    )?.reason ?? "";
  const refused = {
    terminal: "released:runner-budget-exhausted",
    releasedBeforeStart: true,
    payerRefusal,
  };
  const offered = {
    skipped: [{ name: "beta", untilMs: 1, payerRefusal }],
    unplaced: `beta: ${payerRefusal.slice(0, 60)}`,
  };
  const running = {
    terminal: null,
    leaseExpiresAtMs: 1_900_000_000_000,
    standIn: "Account Birch stands in, as Cedar is at its limit",
  };
  for (const [attempt, offer] of [
    [refused, {}],
    [refused, offered],
    [running, {}],
  ] as const) {
    expect(reasonFor("all", attempt, offer)).toMatch(/Birch|Cedar/);
    for (const narrower of ["team-scoped", "owned", "none"])
      expect(reasonFor(narrower, attempt, offer)).not.toMatch(/Birch|Cedar/);
  }
  expect(reasonFor("team-scoped", refused)).toStartWith(
    "Repair round 1 did not start: its account may not pay for this work now.",
  );
  // Runners that wait for the same payer are one sentence, without their names.
  const skipped = ["beta", "gamma"].map((name, at) => ({
    name,
    untilMs: at,
    payerRefusal,
  }));
  expect(
    reasonFor("team-scoped", running, { skipped }).split(
      "Its machine skips an agent: its account may not pay for this work now.",
    ),
  ).toHaveLength(2);
  // Why a host has no room is still told in words that name nobody. Any others
  // may name a runner, which the Hub can't tell.
  const unplaced = "No agent is available for repair.";
  expect(reasonFor("team-scoped", running, { unplaced })).toContain(unplaced);
  const other = "No runner here takes this model.";
  expect(reasonFor("team-scoped", running, { unplaced: other })).toContain(
    "None of its agents takes this work now.",
  );
  expect(reasonFor("all", running, { unplaced: other })).toContain(other);
});
