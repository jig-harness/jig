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

function roundsPayload(
  workId: string,
  rounds: readonly Record<string, unknown>[],
  extra: Partial<{
    totalRounds: number;
    truncated: boolean;
    keptFromMs: number | null;
  }> = {},
) {
  return {
    covers: ["example/app"],
    workId,
    prNumber: 7,
    totalRounds: extra.totalRounds ?? rounds.length,
    truncated: extra.truncated ?? false,
    keptFromMs: extra.keptFromMs ?? null,
    rounds,
  };
}

const round = {
  round: 1,
  headSha: "1".repeat(40),
  startedAtMs: NOW - 60_000,
  endedAtMs: NOW,
  newComments: { kind: "measured", count: 1 },
  openThreads: { kind: "measured", count: 0 },
  openComments: { kind: "measured", count: 0 },
  failures: { kind: "measured", count: 0 },
  conflicts: { kind: "measured", count: 0 },
};

async function bareDetail() {
  const fixture = await writesFixture();
  const { reviewRounds: _rounds, ...bare } = pull;
  fixture.rows(bare);
  fixture.hub.row = bare;
  let answer: (value: unknown) => void = () => undefined;
  Object.defineProperty(fixture.viewer, "show", {
    value: async () => ({ row: bare, approvalHistory: history }),
    writable: true,
  });
  Object.defineProperty(fixture.viewer, "workRounds", {
    value: () => new Promise((done) => (answer = done)),
    writable: true,
  });
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  document.body.append(view.root);
  view.update(fixture.state, { section: "work", workId: bare.workId });
  await until(() => order(view.root).includes("Approval history"));
  const rounds = view.root.querySelector(".wr-section");
  const approval = [...view.root.querySelectorAll("h3")].find(
    (heading) => heading.textContent === "Approval history",
  );
  const dispose = () => {
    view.dispose();
    view.root.remove();
  };
  return { root: view.root, bare, answer, rounds, approval, dispose };
}

test("an item whose row names no rounds holds their room and stays compact when none come", async () => {
  const { root, bare, answer, rounds, approval, dispose } = await bareDetail();
  try {
    expect(rounds?.textContent).toContain("Loading review rounds");
    // The row did not advertise rounds, but a delayed chart must not move what
    // stands below them, so their room is held while the first read runs.
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    expect(order(root).slice(0, 2)).toEqual([
      "Review rounds",
      "Approval history",
    ]);
    answer(roundsPayload(bare.workId, []));
    await until(() => !rounds?.textContent?.includes("Loading"));
    // A response with no rounds keeps the item panel compact.
    expect(rounds?.textContent).toContain("No review rounds recorded yet.");
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelector("svg")).toBeNull();
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  } finally {
    dispose();
  }
});

test("an item whose row names no rounds keeps approval history when rounds arrive", async () => {
  const { root, bare, answer, rounds, approval, dispose } = await bareDetail();
  try {
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    // Loading reserves room for all possible notes, key items, and reading lines
    // via CSS-generated text so hidden labels never leak into textContent.
    expect(rounds?.querySelector(".wr-sizer-note")).not.toBeNull();
    expect(rounds?.querySelector(".wr-sizer-key")?.children).toHaveLength(4);
    expect(rounds?.textContent).not.toContain("no longer kept");
    answer(roundsPayload(bare.workId, [round]));
    await until(() => rounds?.querySelector("svg.wr-svg") !== null);
    // The chart replaces the held room in place inside a shared sizing slot:
    // approval history stays where it stands, after the rounds in reading order.
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelector(".wr-slot .wr-sizer")).not.toBeNull();
    expect(rounds?.textContent).not.toContain("are no longer kept.");
    expect(rounds?.textContent).not.toContain("outside your grant");
    expect(rounds?.textContent).not.toContain("evidence retention or purge");
    expect(rounds?.textContent).not.toContain("read from GitHub");
    expect(rounds?.textContent).not.toContain("Showing latest");
    expect(approval?.isConnected).toBe(true);
    expect(order(root).slice(0, 2)).toEqual(["1 round", "Approval history"]);
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  } finally {
    dispose();
  }
});

test("a retained or combined rounds response stays inside the reserved slot", async () => {
  const { root, bare, answer, rounds, approval, dispose } = await bareDetail();
  try {
    const reserved =
      rounds?.querySelector<HTMLElement>(".wr-sizer-note")?.dataset.text ?? "";
    const reservedKey = [
      ...(rounds?.querySelectorAll<HTMLElement>(".wr-sizer-key > span") ?? []),
    ].map((item) => item.dataset.text);
    expect(reserved).toContain("Showing latest");
    expect(reserved).toContain("are no longer kept.");
    expect(reserved).toContain("withheld");
    expect(reserved).toContain("withdrawn");
    expect(reserved).toContain("read from GitHub after they ended");
    expect(reservedKey).toEqual([
      "New comments",
      "Still open",
      "Open status unknown",
      "Open threads at round",
    ]);

    answer(
      roundsPayload(
        bare.workId,
        [
          {
            ...round,
            round: 499,
            openComments: { kind: "measured", count: 1 },
          },
          {
            ...round,
            round: 500,
            newComments: { kind: "measured", count: 4 },
            openComments: undefined,
            openThreads: { kind: "withheld" },
            failures: { kind: "withdrawn", atMs: NOW - 10_000 },
            conflicts: { kind: "measured", count: 1 },
            readLater: true,
          },
        ],
        { totalRounds: 501, truncated: true, keptFromMs: NOW - 86_400_000 },
      ),
    );
    await until(() => rounds?.querySelector(".wr-note") !== null);
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelector(".wr-slot .wr-sizer")).not.toBeNull();
    const note = rounds?.querySelector(".wr-note")?.textContent ?? "";
    expect(note).toContain("Showing latest 2 of 501 rounds.");
    expect(note).toContain("are no longer kept.");
    expect(note).toContain("withheld");
    expect(note).toContain("withdrawn");
    expect(note).toContain("read from GitHub after they ended");
    expect(rounds?.querySelectorAll(".wr-key > span")).toHaveLength(4);
    expect(reserved.length).toBeGreaterThanOrEqual(note.length);
    expect(order(root).slice(0, 2)).toEqual([
      "2 kept rounds",
      "Approval history",
    ]);
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  } finally {
    dispose();
  }
});

test("rounds hold their room before the feed is live so approval history stays put", async () => {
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
    // The detail can be shown while the saved feed catches up, before the
    // rounds read may run.
    view.update(fixture.set({ phase: "catching-up", parallelWork: true }), {
      section: "work",
      workId: pull.workId,
    });
    await until(() => order(view.root).includes("Approval history"));
    const rounds = view.root.querySelector(".wr-section");
    const approval = [...view.root.querySelectorAll("h3")].find(
      (heading) => heading.textContent === "Approval history",
    );
    expect(rounds?.textContent).toContain(
      "Not live. Waiting for review rounds.",
    );
    expect(rounds?.compareDocumentPosition(approval as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    // The room is already held, so approval history does not move down when
    // the feed goes live and the rounds are read.
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    expect(
      rounds
        ?.querySelector(".wr-slot .wr-sizer-note")
        ?.getAttribute("data-text"),
    ).toContain("Showing latest");
    view.update(fixture.set({ phase: "live", parallelWork: true }), {
      section: "work",
      workId: pull.workId,
    });
    expect(rounds?.textContent).toContain("Loading review rounds");
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    answer(roundsPayload(pull.workId, [round]));
    await until(() => rounds?.querySelector("svg.wr-svg") !== null);
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelector(".wr-slot .wr-sizer")).not.toBeNull();
    expect(order(view.root).slice(0, 2)).toEqual([
      "1 round",
      "Approval history",
    ]);
    const settled = [...view.root.querySelectorAll("h3")].find(
      (heading) => heading.textContent === "Approval history",
    );
    expect(rounds?.compareDocumentPosition(settled as Node) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  } finally {
    view.dispose();
    view.root.remove();
  }
});

test("a first rounds read cut short by the feed dropping keeps the room for its retry", async () => {
  const fixture = await writesFixture();
  fixture.rows(pull);
  fixture.hub.row = pull;
  Object.defineProperty(fixture.viewer, "show", {
    value: async () => ({ row: pull, approvalHistory: history }),
    writable: true,
  });
  let reads = 0;
  let answer: (value: unknown) => void = () => undefined;
  let refuse: (error: unknown) => void = () => undefined;
  Object.defineProperty(fixture.viewer, "workRounds", {
    value: () =>
      new Promise((done, fail) => {
        reads += 1;
        answer = done;
        refuse = fail;
      }),
    writable: true,
  });
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  document.body.append(view.root);
  try {
    view.update(fixture.set({ phase: "live", parallelWork: true }), {
      section: "work",
      workId: pull.workId,
    });
    await until(() => order(view.root).includes("Approval history"));
    const rounds = view.root.querySelector(".wr-section");
    expect(rounds?.textContent).toContain("Loading review rounds");
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    // The feed drops while the first read runs, and the read fails with it.
    fixture.set({ phase: "catching-up", parallelWork: true });
    refuse(new Error("feed dropped"));
    await until(() => rounds?.textContent?.includes("Not live") === true);
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    // Live again: the retry still holds the room, so a nonempty answer
    // replaces it in place instead of pushing approval history down.
    view.update(fixture.set({ phase: "live", parallelWork: true }), {
      section: "work",
      workId: pull.workId,
    });
    expect(reads).toBe(2);
    expect(rounds?.textContent).toContain("Loading review rounds");
    expect(rounds?.querySelector(".wr-hold")).not.toBeNull();
    answer(roundsPayload(pull.workId, [round]));
    await until(() => rounds?.querySelector("svg.wr-svg") !== null);
    expect(rounds?.querySelector(".wr-hold")).toBeNull();
    expect(rounds?.querySelector(".wr-slot .wr-sizer")).not.toBeNull();
    expect(order(view.root).slice(0, 2)).toEqual([
      "1 round",
      "Approval history",
    ]);
  } finally {
    view.dispose();
    view.root.remove();
  }
});
