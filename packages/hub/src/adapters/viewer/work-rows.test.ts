// Scope: a row keeps why a taken-over pull request holds its repair place.
import { expect, test } from "bun:test";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { WorkItem } from "../../storage/index.ts";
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
