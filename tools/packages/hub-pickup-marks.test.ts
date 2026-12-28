// Scope: the marked issues the Hub must not start as pickups (an epic, a
// person's issue, a manual step), why the queue says it holds each, and the
// checks that still stop a start once an offer is out.
import { expect, test } from "bun:test";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, ISSUE, stop, WORK_ID } from "./hub-offers-fixture.ts";
import {
  blockedBy,
  LABEL,
  openPickups,
  type Pickups,
  signal,
} from "./hub-pickups-fixture.ts";
import { baseAnswer, issueAnswer, list } from "./hub-read-fixture.ts";

/** What the queue says about the issue, as a person reads it. */
async function queueReason({ hub, scratch }: Pickups) {
  const projection = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
    now: scratch.clock.now,
  });
  const shown = await projection["work.show"]({ workId: WORK_ID }, {
    access: { repositories: [ISSUE.repo], visibleHostIds: [] },
    signal,
  } as unknown as ViewerReadContext);
  return shown.ok ? shown.value.row.reason : undefined;
}

test.each([
  {
    name: "an epic by its label",
    fields: { labels: list([{ name: LABEL }, { name: "epic" }]) },
    reason: { code: "not-for-pickup", mark: "epic", label: "epic" },
    says: "an epic",
  },
  {
    name: "an epic by its issue type",
    yaml: "issue_tracker: {labels: {epic_types: [Epic]}}",
    fields: { issueType: { name: "Epic" } },
    reason: { code: "not-for-pickup", mark: "epic", label: "Epic" },
    says: "an epic",
  },
  {
    name: "a person's issue",
    fields: { labels: list([{ name: LABEL }, { name: "hitl" }]) },
    reason: { code: "not-for-pickup", mark: "hitl", label: "hitl" },
    says: "a person",
  },
  {
    name: "a person's issue by a facet of the flag",
    fields: { labels: list([{ name: LABEL }, { name: "hitl:legal" }]) },
    reason: { code: "not-for-pickup", mark: "hitl", label: "hitl:legal" },
    says: "a person",
  },
  {
    name: "a person's issue by the repository's own label",
    yaml: "issue_tracker: {labels: {hitl: needs-person}}",
    fields: { labels: list([{ name: LABEL }, { name: "needs-person" }]) },
    reason: { code: "not-for-pickup", mark: "hitl", label: "needs-person" },
    says: "a person",
  },
  {
    name: "a manual step",
    fields: { labels: list([{ name: LABEL }, { name: "manual-ops" }]) },
    reason: { code: "not-for-pickup", mark: "manual-ops", label: "manual-ops" },
    says: "outside the code",
  },
])(
  "$name is not offered, and the queue says why",
  async ({ fields, yaml, reason, says }) => {
    await using pickups = await openPickups();
    if (yaml)
      pickups.reads.answer("JigBase", () =>
        baseAnswer(undefined, { isTruncated: false, text: yaml }),
      );
    await pickups.change(12, fields);
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual([]);
    expect(pickups.stored(12).record.waiting).toEqual({
      status: "blocked",
      reasons: [reason],
      nextDeadlineMs: null,
    });
    expect(await queueReason(pickups)).toContain(says);
  },
);

test("an issue type that is not an epic's, or a label of another repository's roles, is offered", async () => {
  await using pickups = await openPickups();
  pickups.reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "issue_tracker: {labels: {epic_types: [Epic], hitl: needs-person}}",
    }),
  );
  await pickups.change(12, {
    issueType: { name: "Task" },
    labels: list([{ name: LABEL }, { name: "hitl" }]),
  });
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([WORK_ID]);
});

test("a hold, a blocker or a person's mark that comes between the offer and the start starts nothing", async () => {
  for (const [reason, prepare] of [
    ["held", (pickups: Pickups) => stop(pickups, WORK_ID, "hold")],
    [
      "blocked-by",
      async (pickups: Pickups) => {
        await pickups.change(8, { labels: list([]) });
        await pickups.change(12, { blockedBy: blockedBy(8) });
      },
    ],
    [
      "not-for-pickup",
      (pickups: Pickups) =>
        pickups.change(12, {
          labels: list([{ name: LABEL }, { name: "hitl" }]),
        }),
    ],
    [
      "not-for-pickup",
      (pickups: Pickups) =>
        pickups.change(12, {
          labels: list([{ name: LABEL }, { name: "manual-ops" }]),
        }),
    ],
  ] as const) {
    await using pickups = await openPickups();
    await pickups.change(12);
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual([WORK_ID]);
    const offered = await pickups.feed.poll(null);
    await prepare(pickups);
    expect(await claim(pickups, offered)).toMatchObject({ ok: false });
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual([]);
    expect(pickups.reasons(12)).toEqual([reason]);
  }
});

test.each([
  { name: "an epic", type: "Epic", held: true },
  { name: "another type", type: "Bug", held: false },
])(
  "an issue that becomes $name after its offer does not start on it",
  async ({ type, held }) => {
    await using pickups = await openPickups();
    pickups.reads.answer("JigBase", () =>
      baseAnswer(undefined, {
        isTruncated: false,
        text: "issue_tracker: {labels: {epic_types: [Epic]}}",
      }),
    );
    await pickups.change(12, { issueType: { name: "Task" } });
    await pickups.evaluate();
    const offered = await pickups.feed.poll(null);
    expect(await pickups.offered()).toEqual([WORK_ID]);
    // A later read with the same type leaves the offer standing.
    const { offer } = pickups.stored(12);
    await pickups.change(12, { issueType: { name: "Task" } });
    await pickups.evaluate();
    expect(pickups.stored(12).offer?.offerId).toBe(offer?.offerId ?? "");
    await pickups.change(12, { issueType: { name: type } });
    expect(await claim(pickups, offered)).toMatchObject({ ok: false });
    await pickups.evaluate();
    expect(await pickups.offered()).toEqual(held ? [] : [WORK_ID]);
    expect(pickups.reasons(12)).toEqual(held ? ["not-for-pickup"] : undefined);
  },
);

test("an issue type the read could not see holds the issue while epic types are named", async () => {
  await using pickups = await openPickups();
  pickups.reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "issue_tracker: {labels: {epic_types: [Epic]}}",
    }),
  );
  pickups.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer(
      {
        number: variables.number,
        labels: list([{ name: LABEL }]),
        issueType: null,
        updatedAt: "2026-12-01T00:00:00Z",
      },
      [
        {
          type: "FORBIDDEN",
          path: ["repository", "issue", "issueType"],
          message: "Resource not accessible.",
        },
      ],
    ),
  );
  await pickups.change(12);
  await pickups.evaluate();
  expect(await pickups.offered()).toEqual([]);
  expect(pickups.reasons(12)).toEqual(["not-ready"]);
});
