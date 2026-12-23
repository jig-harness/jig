// Scope: Work opened on the items behind a figure of Last 24 hours: what it
// asks the hub, what its chip says, and the way back by its button, the
// address and the browser's back button.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate, WorkListRequest } from "@jig/protocol/contract";
import { endedAtAddress, endedHref } from "../ended-filter.ts";
import { WorkList } from "../work-list.ts";
import { until, useDocument } from "./dom.ts";
import { ready, scope, snapshot } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const MACHINE = "c".repeat(32);
const failed = { hostId: MACHINE, outcome: "failed" } as const;

test("a figure's address names its machine and outcome, and nothing else", () => {
  expect(endedHref(failed)).toBe(`#work?ended=${MACHINE}.failed`);
  expect(endedAtAddress(endedHref(failed, "issue:1"))).toEqual(failed);
  expect(endedAtAddress(`#work?work=queue&ended=${MACHINE}.aborted`)).toEqual({
    hostId: MACHINE,
    outcome: "aborted",
  });
  for (const hash of [
    "#work",
    `#work?ended=${MACHINE}`,
    `#work?ended=${MACHINE}.running`,
    "#work?ended=host-1.failed",
    `#work?ended=${MACHINE.toUpperCase()}.failed`,
  ])
    expect(endedAtAddress(hash)).toBeUndefined();
});

const issue: ViewerRowUpdate = {
  workId: "issue:1",
  repoId: "example/app",
  issueKey: "12",
  title: "Round the totals",
  state: "running",
  evidenceRevision: 3,
  updatedAtMs: snapshot.serverTimeMs,
};

async function openEnded(partial = false) {
  window.history.replaceState(null, "", endedHref(failed));
  const fixture = await writesFixture();
  fixture.rows(issue, ready);
  const asked: WorkListRequest["payload"][] = [];
  fixture.viewer.list = async (query) => {
    asked.push(query);
    return {
      ...scope,
      items: [issue, ready],
      page: snapshot.page,
      ...(query.filter?.endedOn
        ? {
            endedAttempts: {
              attempts: 4,
              items: 2,
              ...(partial ? { partial: true as const } : {}),
            },
          }
        : {}),
    };
  };
  const opened: (string | undefined)[] = [];
  const list = new WorkList(fixture.viewer, "work", (id) => opened.push(id));
  document.body.append(list.root);
  await until(() => asked.length === 1);
  list.update(fixture.state, undefined, true);
  await until(() => !!list.root.querySelector(".work-row"));
  return { fixture, list, asked };
}

const chip = (list: WorkList) =>
  list.root.querySelector<HTMLElement>(".work-ended");

test("Work opens on a figure's items with a chip that counts them and a way back", async () => {
  const { fixture, list, asked } = await openEnded();
  try {
    expect(asked[0]?.filter).toEqual({ endedOn: failed });
    expect(chip(list)?.hidden).toBe(false);
    await until(() =>
      (chip(list)?.textContent ?? "").startsWith("4 attempts on 2 items"),
    );
    expect(chip(list)?.querySelector("[role=status]")?.textContent).toBe(
      "4 attempts on 2 items · Failed on a machine · last 24 hours",
    );
    // The choices and filters of all work stand aside meanwhile.
    expect(list.root.querySelector<HTMLElement>(".work-groups")?.hidden).toBe(
      true,
    );
    // Opening an item keeps the figure in the address.
    expect(
      list.root.querySelector(".work-row .record-title")?.getAttribute("href"),
    ).toBe(endedHref(failed, issue.workId));

    const steps = window.history.length;
    list.root.querySelector<HTMLButtonElement>(".work-ended button")?.click();
    expect(endedAtAddress()).toBeUndefined();
    expect(window.history.length).toBe(steps + 1);
    await until(() => asked.length === 2);
    expect(asked[1]?.filter?.endedOn).toBeUndefined();
    expect(asked[1]?.filter?.group).toBeString();
    expect(chip(list)?.hidden).toBe(true);

    // The back button brings the address, and so the figure, back.
    window.history.replaceState(null, "", endedHref(failed));
    list.restoreGroupFromAddress();
    list.update(fixture.state, undefined, true);
    await until(() => asked.length === 3);
    expect(asked[2]?.filter).toEqual({ endedOn: failed });
    expect(chip(list)?.hidden).toBe(false);
  } finally {
    list.dispose();
    list.root.remove();
    window.history.replaceState(null, "", "#work");
  }
});

test("the chip says when the hub shows only part of a figure's items", async () => {
  const { list } = await openEnded(true);
  try {
    await until(() =>
      (chip(list)?.textContent ?? "").includes("some are not shown to you"),
    );
    expect(chip(list)?.querySelector("[role=status]")?.textContent).toBe(
      "4 attempts on 2 items · Failed on a machine · last 24 hours · some are not shown to you",
    );
  } finally {
    list.dispose();
    list.root.remove();
    window.history.replaceState(null, "", "#work");
  }
});
