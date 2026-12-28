import { expect, spyOn, test } from "bun:test";
import type { WorkRoundsPayload } from "@jig/protocol/work-rounds";
import { type LiveState, LiveViewer } from "../live-viewer.ts";
import { roundsCell } from "../round-spark.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { WorkRoundsSection } from "../work-rounds-section.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";

useDocument();

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const HOUR = 3_600_000;

function liveState(): LiveState {
  return {
    authority: { ...hello, capabilities: ["work.read"] },
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: snapshot.health,
      rows: new Map(),
      inbox: new Map(),
    },
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 1,
    scopeEpoch: 1,
    now: NOW,
  };
}

function makePayload(
  rounds: WorkRoundsPayload["rounds"],
  extra: Partial<
    Pick<WorkRoundsPayload, "totalRounds" | "truncated" | "keptFromMs">
  > = {},
): WorkRoundsPayload {
  return {
    ...scope,
    workId: "pull:github.com:123:7",
    prNumber: 7,
    covers: ["example/app"],
    totalRounds: extra.totalRounds ?? rounds.length,
    truncated: extra.truncated ?? false,
    keptFromMs: extra.keptFromMs ?? null,
    rounds,
  };
}

test("WorkRoundsSection renders rounds plot, distinguishes measured zero from unread gap, and steps cleanly", async () => {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const state = liveState();
  spyOn(viewer, "state", "get").mockReturnValue(state);
  spyOn(viewer, "workRounds").mockResolvedValue(
    makePayload([
      {
        round: 1,
        headSha: SHA1,
        startedAtMs: NOW - 3 * HOUR,
        endedAtMs: NOW - 2 * HOUR,
        newComments: { kind: "measured", count: 4 },
        openThreads: { kind: "measured", count: 2 },
        openComments: { kind: "measured", count: 1 },
        failures: { kind: "measured", count: 1 },
        conflicts: { kind: "measured", count: 1 },
      },
      {
        round: 2,
        headSha: SHA2,
        startedAtMs: NOW - 2 * HOUR,
        endedAtMs: NOW - HOUR,
        newComments: { kind: "measured", count: 0 },
        openThreads: { kind: "measured", count: 0 },
        failures: { kind: "measured", count: 0 },
        conflicts: { kind: "measured", count: 0 },
      },
      {
        round: 3,
        headSha: SHA3,
        startedAtMs: NOW - HOUR,
        endedAtMs: null,
        newComments: { kind: "absent" },
        openThreads: { kind: "absent" },
        failures: { kind: "absent" },
        conflicts: { kind: "absent" },
      },
    ]),
  );

  const section = new WorkRoundsSection(viewer);
  try {
    section.update(state, "pull:github.com:123:7");
    await until(() => section.root.querySelector("svg.wr-svg") !== null);

    expect(section.root.querySelector("rect.wr-bar-open")).not.toBeNull();
    // Defaults to latest round (Round 3 = unread gap, never zero!).
    expect(section.root.textContent).toContain("3 rounds");
    expect(section.root.textContent).toContain("4 comments (partial)");
    expect(section.root.textContent).toContain("Round 3 of 3");
    expect(section.root.textContent).toContain("Unread new comments");
    expect(section.root.textContent).toContain("Checks unknown");
    // An outcome that is not known looks neither passed nor failed.
    const outcomes = () =>
      [...section.root.querySelectorAll(".wr-reading span")].map(
        (part) => part.className,
      );
    expect(outcomes()).toEqual(["", ""]);

    // Step back to Round 2 (measured 0 new comments, checks passed, no conflict).
    const prevBtn = () =>
      section.root.querySelector<HTMLButtonElement>(
        "button[aria-label='Previous round']",
      );
    prevBtn()?.click();
    expect(section.root.textContent).toContain("Round 2 of 3");
    expect(section.root.textContent).toContain("0 new comments");
    expect(section.root.textContent).toContain("0 open threads");
    expect(section.root.textContent).toContain("Checks passed");
    expect(section.root.textContent).toContain("No conflict");
    expect(outcomes()).toEqual(["wr-passed", "wr-passed"]);

    // Step back to Round 1 (4 new comments, 2 open threads, 1 failed check, conflict).
    prevBtn()?.click();
    expect(section.root.textContent).toContain("Round 1 of 3");
    expect(section.root.textContent).toContain("4 new comments");
    expect(section.root.textContent).toContain("2 open threads");
    expect(section.root.textContent).toContain("1 failed check");
    expect(section.root.textContent).toContain("Merge conflict");
    expect(outcomes()).toEqual(["wr-fail", "wr-warn"]);
    // Reaching round 1 disables Previous and hands focus to Next.
    const nextBtn = section.root.querySelector<HTMLButtonElement>(
      "button[aria-label='Next round']",
    );
    expect(prevBtn()?.disabled).toBe(true);
    expect(nextBtn?.disabled).toBe(false);
  } finally {
    section.dispose();
  }
});

test("WorkRoundsSection names withdrawn failures/conflicts and truncation", async () => {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const state = liveState();
  spyOn(viewer, "state", "get").mockReturnValue(state);
  spyOn(viewer, "workRounds").mockResolvedValue(
    makePayload(
      [
        {
          round: 501,
          headSha: SHA1,
          startedAtMs: NOW - HOUR,
          endedAtMs: null,
          newComments: { kind: "measured", count: 1 },
          openThreads: { kind: "measured", count: 0 },
          failures: { kind: "withdrawn", atMs: NOW - 10_000 },
          conflicts: { kind: "measured", count: 0 },
        },
      ],
      { totalRounds: 501, truncated: true, keptFromMs: Date.UTC(2026, 4, 3) },
    ),
  );
  const section = new WorkRoundsSection(viewer);
  try {
    section.update(state, "pull:github.com:123:7");
    await until(() => section.root.querySelector("svg.wr-svg") !== null);
    expect(section.root.textContent).toContain(
      "Showing latest 1 of 501 rounds. Rounds before May 3 UTC are no longer kept.",
    );
    expect(section.root.querySelector("h3")?.textContent).toBe("1 kept round");
    expect(section.root.textContent).toContain(
      "Some rounds were withdrawn after evidence retention or purge.",
    );
    // A withdrawn outcome is drawn as unknown, never as the failed mark.
    const marks = [...section.root.querySelectorAll("svg .wr-mark")];
    expect(marks.map((mark) => mark.textContent)).toEqual(["?", "·"]);
    expect(section.root.querySelector("svg .wr-fail")).toBeNull();
    expect(section.root.textContent).toContain(
      "? Unread, withheld or withdrawn",
    );
  } finally {
    section.dispose();
  }
});

test("WorkRoundsSection says which counts were read after their round", async () => {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const state = liveState();
  spyOn(viewer, "state", "get").mockReturnValue(state);
  const round = {
    round: 1,
    headSha: SHA1,
    startedAtMs: NOW - HOUR,
    endedAtMs: NOW - HOUR / 2,
    newComments: { kind: "measured", count: 3 },
    openThreads: { kind: "absent" },
    failures: { kind: "measured", count: 0 },
    conflicts: { kind: "measured", count: 0 },
  } as const;
  const note = "Some rounds were read from GitHub after they ended.";
  const spy = spyOn(viewer, "workRounds").mockResolvedValueOnce(
    makePayload([{ ...round, readLater: true }]),
  );
  const section = new WorkRoundsSection(viewer);
  try {
    section.update(state, "pull:github.com:123:7");
    await until(() => section.root.querySelector("svg.wr-svg") !== null);
    expect(section.root.textContent).toContain(note);

    spy.mockResolvedValueOnce(makePayload([round]));
    section.update(state, "pull:github.com:123:8");
    await until(
      () =>
        section.root.querySelector("svg.wr-svg") !== null &&
        !section.root.textContent?.includes(note),
    );
  } finally {
    section.dispose();
  }
});

test("WorkRoundsSection names withheld rounds and degrades cleanly on older Hubs (404)", async () => {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const state = liveState();
  spyOn(viewer, "state", "get").mockReturnValue(state);
  const spy = spyOn(viewer, "workRounds").mockResolvedValueOnce(
    makePayload([
      {
        round: 1,
        headSha: SHA1,
        startedAtMs: NOW - HOUR,
        endedAtMs: null,
        newComments: { kind: "withheld" },
        openThreads: { kind: "withheld" },
        failures: { kind: "withheld" },
        conflicts: { kind: "withheld" },
      },
    ]),
  );

  const section = new WorkRoundsSection(viewer);
  try {
    section.update(state, "pull:github.com:123:7");
    await until(() => section.root.querySelector("svg.wr-svg") !== null);
    expect(section.root.textContent).toContain(
      "Some rounds rest on work outside your grant and are withheld.",
    );
    expect(section.root.textContent).toContain("New comments withheld");
    // A withheld outcome is drawn without the conflict or failure colour.
    expect(section.root.querySelector("svg .wr-fail, svg .wr-warn")).toBeNull();

    // Switching to another PR on an older Hub that answers 404 shows honest fallback.
    spy.mockRejectedValueOnce(new ViewerError("not-found"));
    section.update(state, "pull:github.com:123:8");
    await until(() =>
      (section.root.textContent ?? "").includes(
        "Jig does not report per-round review history yet.",
      ),
    );
    expect(section.root.querySelector("svg.wr-svg")).toBeNull();
  } finally {
    section.dispose();
  }
});

test.each([60, 500])(
  "WorkRoundsSection keeps round numbers apart and inside the plot with %d rounds",
  async (count) => {
    const viewer = new LiveViewer(new ViewerProtocol(browser));
    const state = liveState();
    spyOn(viewer, "state", "get").mockReturnValue(state);
    const measured = { kind: "measured", count: 1 } as const;
    spyOn(viewer, "workRounds").mockResolvedValue(
      makePayload(
        Array.from({ length: count }, (_, i) => ({
          round: 501 - count + i,
          headSha: SHA1,
          startedAtMs: NOW - HOUR,
          endedAtMs: null,
          newComments: measured,
          openThreads: measured,
          failures: measured,
          conflicts: measured,
        })),
        { totalRounds: 500, truncated: true },
      ),
    );
    const section = new WorkRoundsSection(viewer);
    try {
      section.update(state, "pull:github.com:123:7");
      await until(() => section.root.querySelector("svg.wr-svg") !== null);
      const labels = [
        ...section.root.querySelectorAll("svg .wr-round-num"),
      ].map((label) => ({
        x: Number(label.getAttribute("x")),
        half: (label.textContent ?? "").length * 4.5,
      }));
      expect(labels.length).toBeGreaterThan(3);
      for (const [i, label] of labels.entries()) {
        expect(label.x + label.half).toBeLessThanOrEqual(390);
        const next = labels[i + 1];
        if (next) expect(next.x - label.x).toBeGreaterThanOrEqual(30);
      }
    } finally {
      section.dispose();
    }
  },
);

test("the row chart distinguishes currently open comments from historical totals", () => {
  const cell = roundsCell({
    ...ready,
    reviewRounds: {
      count: 3,
      newComments: [5, 3, 0],
      openComments: [1, "absent", 0],
      comments: 8,
      openThreads: 1,
    },
  });
  expect(
    cell.querySelector(".round-bar-open")?.hasAttribute("stroke-dasharray"),
  ).toBe(true);
  expect(
    cell
      .querySelector(".round-bar:not(.round-bar-open)")
      ?.hasAttribute("stroke-dasharray"),
  ).toBe(false);
  expect(cell.querySelectorAll(".round-bar-open")).toHaveLength(1);
  expect(cell.querySelectorAll(".round-bar-unknown")).toHaveLength(1);
  expect(cell.querySelector("svg")?.getAttribute("aria-label")).toContain(
    "1 open",
  );
});

test("the detail chart distinguishes unavailable open status from a measured zero", async () => {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const state = liveState();
  spyOn(viewer, "state", "get").mockReturnValue(state);
  spyOn(viewer, "workRounds").mockResolvedValue(
    makePayload([
      {
        round: 1,
        headSha: SHA1,
        startedAtMs: NOW - HOUR,
        endedAtMs: NOW - 1000,
        newComments: { kind: "measured", count: 4 },
        openThreads: { kind: "measured", count: 2 },
        failures: { kind: "absent" },
        conflicts: { kind: "absent" },
      },
      {
        round: 2,
        headSha: SHA2,
        startedAtMs: NOW - 1000,
        endedAtMs: null,
        newComments: { kind: "measured", count: 4 },
        openComments: { kind: "measured", count: 2 },
        openThreads: { kind: "measured", count: 2 },
        failures: { kind: "absent" },
        conflicts: { kind: "absent" },
      },
    ]),
  );
  const section = new WorkRoundsSection(viewer);
  try {
    section.update(state, "pull:github.com:123:7");
    await until(() => section.root.querySelector("svg.wr-svg") !== null);
    expect(
      section.root
        .querySelector(".wr-bar-open")
        ?.hasAttribute("stroke-dasharray"),
    ).toBe(true);
    expect(
      section.root
        .querySelector(".wr-bar:not(.wr-bar-open)")
        ?.hasAttribute("stroke-dasharray"),
    ).toBe(false);
    expect(section.root.querySelectorAll(".wr-bar-unknown")).toHaveLength(1);
    section.root.querySelector<HTMLButtonElement>(".wr-step-btn")?.click();
    expect(section.root.querySelector(".wr-reading")?.textContent).toContain(
      "Open status unknown",
    );
  } finally {
    section.dispose();
  }
});
