// Scope: a Jira issue that still shows an earlier claim: when a person is asked at
// the first refusal, and when the issue is refused like any other. The clock is
// the test's own; nothing here waits.
import { expect, test } from "bun:test";
import { markerText } from "../../packages/dispatcher/src/publisher/jira-claim-look.ts";
import { status } from "./hub-jira-rules.ts";
import {
  foreignComment,
  HUB_ID,
  leaseOf,
  nameOf,
  openClaimer,
  openSite,
  ownComment,
  PERSON,
  US,
} from "./jira-claim-fixture.ts";

type Fields = Parameters<typeof openSite>[0];

test("what a claim that ended still holds is told at the first refusal", async () => {
  const known = ["lease-7", leaseOf(1)];
  const mark = markerText(HUB_ID, "lease-7");
  const busy = status("indeterminate");
  const told = { kind: "needs-person", wrote: false };
  const refused = { kind: "ended", wrote: false };
  for (const [fields, author, text, end, words] of [
    [{ assignee: US }, US, mark, told, "already assigned to the Hub's own"],
    [{ assignee: US, status: busy }, US, mark, told, "already assigned"],
    [{ status: busy }, US, mark, told, `in ${busy.name}`],
    // A person has it, or is done with it.
    [{ assignee: PERSON }, US, mark, refused, "someone else"],
    [{ status: status("done"), assignee: US }, US, mark, refused, "is closed"],
    // No record that a claim of this Hub wrote it.
    [{ assignee: US }, US, "Mine.", refused, "already assigned"],
    [{ assignee: US }, PERSON, mark, refused, "already assigned"],
    [
      ...[{ assignee: US }, US, markerText(HUB_ID, "lease-8")],
      ...[refused, "already assigned"],
    ],
    [
      ...[{ assignee: US }, US, markerText("hub-2", "lease-7")],
      ...[refused, "already assigned"],
    ],
  ] as [Fields, object, string, object, string][]) {
    await using site = openSite(fields);
    using on = openClaimer(site, { known, attempt: 2 });
    foreignComment(site, author, text);
    const seen = await on.claim();
    expect({ words, ...seen }).toMatchObject({ words, ...end });
    expect("reason" in seen && seen.reason).toContain(words);
    if (end === told)
      expect("reason" in seen && seen.reason).toContain("delete");
    expect(site.writes()).toEqual([]);
    expect(on.told).toEqual([]);
    expect(on.saved).toEqual([]);
  }
});

test("a refusal waits for the Hub's word on a marker", async () => {
  await using site = openSite({ assignee: US });
  using on = openClaimer(site, { known: ["lease-7"], attempt: 2 });
  foreignComment(site, US, markerText(HUB_ID, "lease-7"));
  const { facts } = on.says;
  on.says.facts = undefined;
  site.at(() => {
    if (on.waits.length === 2) on.says.facts = facts;
  });
  expect(await on.claim()).toMatchObject({ kind: "needs-person" });
  expect(on.waits).toHaveLength(2);
});

/** The status that a claim gives, in a workflow that files it under "To Do". */
const taken = {
  ...status("indeterminate"),
  statusCategory: status("new").statusCategory,
};
const way = (id: string, change: object = {}) => ({
  ...{ id, name: `Move ${id}`, to: taken, hasScreen: false },
  ...change,
});

test("what an earlier claim left is told whatever the workflow offers", async () => {
  const told = { kind: "needs-person", wrote: false };
  const refused = { kind: "ended", wrote: false };
  const mark = markerText(HUB_ID, "lease-7");
  for (const [fields, offered, text, end, words] of [
    [{}, [way("1")], mark, told, 'already in "In Progress"'],
    [{}, [], mark, told, "no transition"],
    [{}, [way("1"), way("2")], mark, told, "several transitions"],
    [{}, [way("1", { to: status("done") })], mark, told, "no transition"],
    // A person has it, or no claim of this Hub is known to have been here.
    [{ assignee: PERSON }, [], mark, refused, "someone else"],
    [{}, [], "Mine.", refused, "no transition"],
    [{}, [way("1")], markerText(HUB_ID, "lease-8"), refused, "already in"],
  ] as [Fields, object[], string, object, string][]) {
    await using site = openSite({ status: taken, ...fields });
    site.jira.state.transitions = { "3": offered } as never;
    using on = openClaimer(site, { known: ["lease-7"], attempt: 2 });
    foreignComment(site, US, text);
    const seen = await on.claim();
    expect({ words, ...seen }).toMatchObject({ words, ...end });
    expect("reason" in seen && seen.reason).toContain(words);
    expect("reason" in seen && seen.reason.includes("delete")).toBe(
      end === told,
    );
    expect(site.writes()).toEqual([]);
  }
});

/** A site whose issue has 120 comments, Jig's own at the place `mine`. Page two
 * gets no answer the first `silent` times. */
async function longList(mine: number, silent: number) {
  const site = openSite({ status: status("indeterminate") });
  for (let at = 0; at < 120; at += 1)
    await ownComment(
      site,
      at === mine ? markerText(HUB_ID, "lease-7") : `Comment ${at}`,
    );
  let left = silent;
  site.at((request) => {
    if (nameOf(request) !== "GET comment" || request.query.startAt === "0")
      return undefined;
    left -= 1;
    return left >= 0 ? new Response("", { status: 503 }) : undefined;
  });
  return site;
}

test("comments that were not read to their end do not say that no claim was here", async () => {
  const told = { kind: "needs-person", wrote: false };
  const deferred = { kind: "deferred", wrote: false };
  for (const [mine, silent, end, waits] of [
    [110, 0, told, 0],
    [110, 1, told, 1],
    [110, Infinity, deferred, 7],
    // What was read is enough.
    [3, Infinity, told, 0],
    [-1, 1, { kind: "ended", wrote: false }, 1],
  ] as const) {
    await using site = await longList(mine, silent);
    const before = site.writes().length;
    using on = openClaimer(site, { known: ["lease-7"], attempt: 2 });
    expect({ mine, silent, ...(await on.claim()) }).toMatchObject(end);
    expect({ mine, silent, waits: on.waits.length }).toEqual({
      ...{ mine, silent, waits },
    });
    expect(site.writes()).toHaveLength(before);
  }
});
