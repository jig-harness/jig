// Scope: the Inbox card of a machine that stays away with a result it has not
// published, or with a write of unknown outcome that no stop settles:
// what it asks, which machine it names and to whom, and that it offers no press
// of its own.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { InboxView } from "../inbox-view.ts";
import { relayHref } from "../routes.ts";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { shared } from "./health-case.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const HOUR = 60 * 60_000;
const row: ViewerRowUpdate = {
  workId: "issue:github.com:1:22",
  repoId: REPO,
  issueKey: "22",
  title: "Export report",
  state: "checking",
  evidenceRevision: 1,
  updatedAtMs: NOW,
  attempt: 1,
  hostId: shared.hostId,
  reason: "The lease of attempt 1 ended before its result was published.",
};
const away: ViewerInboxItem = {
  inboxId: `away:${row.workId}:1`,
  occurrenceId: `away:${row.workId}:1:${NOW - HOUR}`,
  workId: row.workId,
  repoId: REPO,
  category: "budget-exhausted",
  summary: "Machine away with an unpublished result: #22 · Export report",
  createdAtMs: NOW - HOUR,
};
const spent: ViewerInboxItem = {
  ...away,
  inboxId: "exhausted:issue:github.com:1:9:1",
  occurrenceId: "exhausted:issue:github.com:1:9:1",
  workId: "issue:github.com:1:9",
  summary: "No attempts remain: #9 · Retry loop",
  createdAtMs: NOW - 5 * HOUR,
};

async function open(fleetScope: "all" | "none", card = away) {
  const fixture = await writesFixture();
  const { hostId: _, ...unnamed } = row;
  const sees = fleetScope === "all";
  fixture.rows(sees ? row : unnamed);
  const { view: seen, authority } = fixture.state;
  if (!seen || !authority) throw new Error("No view");
  fixture.set({
    authority: { ...authority, fleetScope },
    view: {
      ...seen,
      health: { ...seen.health, ...(sees ? { hosts: [shared] } : {}) },
      inbox: new Map([spent, card].map((item) => [item.inboxId, item])),
    },
  });
  const view = new InboxView(fixture.state, fixture.writes);
  view.update(fixture.state, card.inboxId);
  return view;
}

test("the card says what a person can do, before work whose attempts are spent", async () => {
  const view = await open("all");
  const titles = [...view.root.querySelectorAll(".record-title")];
  expect(titles.map(({ textContent }) => textContent)).toEqual([
    "Wait for the machine that holds “Export report”?",
    "Try “Retry loop” again?",
  ]);
  const text = view.detail.textContent ?? "";
  expect(text).toContain("#22 / Machine away");
  expect(text).toContain("Bring the machine back.");
  // A machine whose dispatcher only restarted is still heard from.
  expect(text).toContain("its lease on the work ended over an hour ago");
  expect(text).toContain("choose Stop under More requests");
  expect(text).toContain(row.reason ?? "");
  expect(view.detail.querySelector(".open-work")?.getAttribute("href")).toBe(
    relayHref("work", row.workId),
  );
  expect(view.detail.querySelectorAll("button")).toHaveLength(0);
  view.dispose();
});

test("the card names the machine only to a viewer who may see it", async () => {
  const seen = await open("all");
  expect(seen.detail.textContent).toContain(shared.displayName);
  const unseen = await open("none");
  expect(unseen.detail.textContent).toContain("Machine away");
  expect(unseen.detail.textContent).not.toContain(shared.displayName);
  seen.dispose();
  unseen.dispose();
});

test("a write of unknown outcome has words of its own, which do not advise a stop", async () => {
  const view = await open("all", {
    ...away,
    summary:
      "Machine away with a write of unknown outcome: #22 · Export report",
  });
  const text = view.detail.textContent ?? "";
  expect(text).toContain("#22 / Machine away");
  expect(text).toContain("could not confirm whether a write of this machine");
  expect(text).toContain("revoke the machine");
  expect(text).toContain("Stop does not settle the write");
  expect(text).not.toContain("finished work that it has not published");
  // The card stays after a stop, also of work that has no pull request yet.
  expect(text).toContain("Jig starts nothing more for this work");
  expect(text).not.toContain("opened the pull request");
  expect(text).not.toContain("choose Stop");
  expect(view.detail.querySelectorAll("button")).toHaveLength(0);
  view.dispose();
});
