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
  openClaimer,
  openSite,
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
