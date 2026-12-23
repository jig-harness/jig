import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const pull: ViewerRowUpdate = {
  workId: "pull:github.com:123:7",
  repoId: "example/app",
  prNumber: 7,
  title: "Round the totals",
  url: "https://github.com/example/app/pull/7",
  state: "waiting",
  hostId: null,
  evidenceRevision: 3,
  updatedAtMs: NOW - 17 * 60_000,
  reviewRounds: {
    count: 3,
    newComments: [2, 1, 0],
    comments: 3,
    openThreads: 1,
  } as unknown as NonNullable<ViewerRowUpdate["reviewRounds"]>,
};

const history = {
  baseRef: "main",
  forgeDecision: "review-required",
  coverage: "complete",
  events: [],
};

/** Where each part of the panel stands, in reading and keyboard order. */
const order = (root: HTMLElement) =>
  [...root.querySelectorAll("h3")].map((heading) => heading.textContent);

test("the review rounds stand above the approval history, before and after they arrive", async () => {
  const fixture = await writesFixture();
  fixture.rows(pull);
  fixture.hub.row = pull;
  Object.defineProperty(fixture.viewer, "show", {
    value: async () => ({ row: pull, approvalHistory: history }),
    writable: true,
  });
  let answer: (value: unknown) => void = () => undefined;
  Object.defineProperty(fixture.viewer, "workRounds", {
    value: () => new Promise((done) => (answer = done)),
    writable: true,
  });
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  document.body.append(view.root);
  try {
    view.update(fixture.state, { section: "work", workId: pull.workId });
    await until(() => order(view.root).includes("Approval history"));
    const rounds = view.root.querySelector(".wr-section");
    const approval = [...view.root.querySelectorAll("h3")].find(
      (heading) => heading.textContent === "Approval history",
    );
    expect(rounds?.textContent).toContain("Loading review rounds");
    expect(order(view.root).slice(0, 2)).toEqual([
      "Review rounds",
      "Approval history",
    ]);
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    // The space the plot takes is held while the rounds are read.
    expect(rounds?.querySelector(".wr-plot-wrap")).not.toBeNull();
    answer({
      covers: ["example/app"],
      workId: pull.workId,
      prNumber: 7,
      totalRounds: 0,
      truncated: false,
      keptFromMs: null,
      rounds: [],
    });
    await until(() => !rounds?.textContent?.includes("Loading"));
    expect(order(view.root).indexOf("Approval history")).toBeGreaterThan(0);
    // A later read of the same item keeps what the last one said in place.
    fixture.rows(pull);
    view.update(
      { ...fixture.state, now: NOW + 61_000, dataVersion: 2 },
      { section: "work", workId: pull.workId },
    );
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelectorAll("p")).toHaveLength(1);
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  } finally {
    view.dispose();
    view.root.remove();
  }
});

test("an item whose row names no rounds holds no room for them", async () => {
  const fixture = await writesFixture();
  const { reviewRounds: _rounds, ...bare } = pull;
  fixture.rows(bare);
  fixture.hub.row = bare;
  Object.defineProperty(fixture.viewer, "workRounds", {
    value: () => new Promise(() => undefined),
    writable: true,
  });
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  try {
    view.update(fixture.state, { section: "work", workId: bare.workId });
    const rounds = view.root.querySelector(".wr-section");
    expect(rounds?.textContent).toContain("Loading review rounds");
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
  } finally {
    view.dispose();
  }
});
