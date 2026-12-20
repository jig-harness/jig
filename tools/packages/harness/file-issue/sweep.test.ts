import { failureLine } from "../../../../packages/harness/src/skills/file-issue/lib/pace.ts";
import { sweepSettings } from "../../../../packages/harness/src/skills/file-issue/lib/sweep-settings.ts";
import { describe, expect, it } from "bun:test";
import {
  pacedWriter,
  WriteRefused,
} from "../../../../packages/harness/src/skills/file-issue/lib/pace.ts";
import {
  type SweepOptions,
  sweep,
  sweepComment,
  sweepLines,
  sweepMarker,
} from "../../../../packages/harness/src/skills/file-issue/lib/sweep.ts";
import {
  FakeRepo,
  facetsFor,
  fakeClock,
  LABEL_SECTION,
  labelled,
  NATIVE_SECTION,
} from "./fake-repo.ts";

const none = () => [];

/** A repository on labels: complete issues, and incomplete ones in every state. */
function setup() {
  const repo = new FakeRepo();
  for (let n = 1; n <= 6; n++)
    repo.add(`#${n}`, { labels: labelled("bug", "high", "small") });
  repo.add("#10", { labels: ["bug", "small"] }); // no priority
  repo.add("#11", { labels: ["feature", "priority: low"] }); // no size
  repo.add("#12", { labels: ["epic", "feature", "priority: low"] }); // an epic needs none
  repo.add("#13", { state: "started", labels: ["priority: low", "xs"] }); // no type, started
  repo.add("#14", { state: "triage", labels: [] }); // in triage: not read again
  repo.add("#15", { state: "unstarted", labels: ["docs", "xs"] }); // no priority
  repo.add("#16", { state: "closed", labels: [] });
  return repo;
}

describe("the weekly sweep", () => {
  it("reports each incomplete issue by key, and writes nothing without --yes", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const report = await sweep(tracker, {
      apply: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.listed.map((i) => [i.identifier, i.missing])).toEqual([
      ["#10", ["priority"]],
      ["#11", ["size"]],
      ["#15", ["priority"]],
    ]);
    expect(report.started.map((i) => [i.identifier, i.missing])).toEqual([
      ["#13", ["type"]],
    ]);
    expect(report.counts.priority).toEqual({ required: 11, lacking: 2 });
    expect(repo.writes).toEqual([]);
    const text = sweepLines(report).join("\n");
    expect(text).toContain("#10  state backlog  missing priority");
    expect(text).not.toContain("title of");
  });

  it("moves each one not yet started to triage once, commenting first, and lists the started ones", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const writer = pacedWriter(fakeClock());
    const report = await sweep(tracker, { apply: true, retired: none, writer });
    expect(report.moved).toEqual(["#10", "#11", "#15"]);
    expect(repo.get("#10").state).toBe("triage");
    expect(repo.get("#13").state).toBe("started");
    expect(repo.get("#10").comments).toEqual([
      sweepComment(report.listed[0] as (typeof report.listed)[0]),
    ]);
    expect(repo.get("#10").comments[0]).toStartWith(
      "<!-- jig:issue-fields missing=priority -->\n",
    );
    expect(repo.writes.map((w) => `${w.kind} ${w.key}`)).toEqual([
      "comment #10",
      "transition #10",
      "comment #11",
      "transition #11",
      "comment #15",
      "transition #15",
    ]);
    const again = await sweep(tracker, { apply: true, retired: none, writer });
    expect(again.listed).toEqual([]);
    expect(repo.writes).toHaveLength(6);
  });

  it("stops at its caps and reports what remains", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const report = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
      limits: { pages: 1, pageSize: 2, moves: 1 },
    });
    expect(report.readCapped).toBe(true);
    expect(report.listed.map((i) => i.identifier)).toEqual(["#10", "#11"]);
    expect(report.moved).toEqual(["#10"]);
    expect(sweepLines(report).slice(-2)).toEqual([
      "moved 1 to triage (1 commented on); 1 remain, and more past the read's page cap",
      "the next run moves what remains past this run's cap",
    ]);
    // The next run starts from the issues still outside triage.
    const next = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
      limits: { pages: 1, pageSize: 2, moves: 1 },
    });
    expect(next.moved).toEqual(["#11"]);
  });

  it("stops at a refused write, and a later run moves the issue without a second comment", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    repo.refuse = (w) =>
      w.kind === "transition" && w.key === "#10"
        ? Object.assign(new Error("Resource not accessible by integration"), {
            status: 403,
          })
        : null;
    const report = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.moved).toEqual([]);
    expect(report.commented).toEqual(["#10"]);
    expect(report.stopped).toBe("move #10 to triage: refused (HTTP 403)");
    const lines = sweepLines(report);
    expect(lines).toContain("moved 0 to triage (1 commented on); 3 remain");
    expect(lines.at(-1)).toBe(
      "stopped: move #10 to triage: refused (HTTP 403)",
    );
    repo.refuse = () => null;
    const progress: string[] = [];
    const next = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
      progress: (line) => progress.push(line),
    });
    expect(next.moved).toEqual(["#10", "#11", "#15"]);
    expect(next.commented).toEqual(["#11", "#15"]);
    expect(repo.get("#10").comments).toHaveLength(1);
    expect(progress).toEqual([
      "moved #10 to triage (its comment was already there)",
      "moved #11 to triage",
      "moved #15 to triage",
    ]);
  });

  it("waits out a Retry-After three times, and stops at the fourth refusal", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    let refusals = 3;
    repo.refuse = (w) =>
      w.kind === "comment" && refusals-- > 0
        ? Object.assign(new Error("secondary rate limit"), {
            unavailable: true,
            retryAfterSec: 60,
          })
        : null;
    const clock = fakeClock();
    const report = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(clock),
    });
    expect(clock.slept).toEqual([60_000, 60_000, 60_000]);
    expect(report.moved).toEqual(["#10", "#11", "#15"]);
    refusals = 4;
    repo.add("#20", { labels: ["bug"] });
    const stopped = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(clock),
    });
    expect(stopped.moved).toEqual([]);
    expect(stopped.stopped).toBe(
      "comment on #20: unavailable, retry after 60s (after 3 waits this run)",
    );
  });

  it("honours at most three Retry-After waits a run, across its writes", async () => {
    const clock = fakeClock();
    const writer = pacedWriter(clock);
    const refused = (times: number) => {
      let left = times;
      return async () => {
        if (left-- > 0)
          throw Object.assign(new Error("rate limited"), {
            unavailable: true,
            retryAfterSec: 5,
          });
      };
    };
    await writer.write("comment on #1", refused(2));
    await writer.write("move #1 to triage", refused(1));
    expect(
      await writer
        .write("comment on #2", refused(1))
        .catch((e: unknown) =>
          e instanceof WriteRefused ? e.message : String(e),
        ),
    ).toBe(
      "comment on #2: unavailable, retry after 5s (after 3 waits this run)",
    );
    expect(clock.slept).toEqual([5000, 5000, 5000]);
  });

  it("moves nothing when more than half of the issues that must carry a facet lack it", async () => {
    const repo = new FakeRepo();
    for (let n = 1; n <= 3; n++) repo.add(`#${n}`, { labels: ["bug", "xs"] });
    repo.add("#4", { labels: labelled("bug", "low", "xs") });
    const { tracker } = repo.view(LABEL_SECTION);
    const report = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.storeProblem).toBe(
      "priority: 3 of the 4 open issues outside triage that must carry it lack it, more than half, which is a store that stopped answering, not a pile of bad filings; moving none",
    );
    expect(report.read).toBe(true);
    expect(report.moved).toEqual([]);
    expect(repo.writes).toEqual([]);
    const lines = sweepLines(report);
    expect(lines).toContain("  #1  state backlog  missing priority");
    expect(lines.at(-1)).toStartWith("store problem, nothing moved: priority:");
  });

  it("moves nothing when a store fails closed", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const failing = {
      ...tracker,
      facetStores: async () => {
        const stores = await tracker.facetStores();
        return {
          ...stores,
          facets: stores.facets.map((f) =>
            f.facet === "priority"
              ? {
                  ...f,
                  health: {
                    status: "failed" as const,
                    error: "the Priority field: refused (FORBIDDEN)",
                  },
                }
              : f,
          ),
        };
      },
    };
    const report = await sweep(failing, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.storeProblem).toBe(
      "priority: the Priority field: refused (FORBIDDEN)",
    );
    expect(report.read).toBe(false);
    expect(report.listed).toEqual([]);
    expect(repo.writes).toEqual([]);
    expect(sweepLines(report).at(-1)).toBe(
      "store problem, nothing read or moved: priority: the Priority field: refused (FORBIDDEN)",
    );
  });

  it("still sweeps when a store only cannot file some issue types", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const filingOnly = {
      ...tracker,
      facetStores: async () => {
        const stores = await tracker.facetStores();
        return {
          ...stores,
          facets: stores.facets.map((f) =>
            f.facet === "size"
              ? {
                  ...f,
                  health: {
                    status: "failed" as const,
                    error: "size is not on the create screen of Sub-task",
                    fails: "filing a Sub-task with the facet set fails",
                  },
                }
              : f,
          ),
        };
      },
    };
    const report = await sweep(filingOnly, {
      apply: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.storeProblem).toBeNull();
    expect(report.read).toBe(true);
  });

  it("paces its writes at 30 a minute", async () => {
    const clock = fakeClock();
    const writer = pacedWriter(clock);
    for (let n = 0; n < 30; n++) await writer.write("w", async () => undefined);
    expect(clock.slept).toEqual([]);
    await writer.write("w", async () => undefined);
    expect(clock.slept).toEqual([60_000]);
    expect(writer.attempts).toBe(31);
  });

  it("lists a retired label, the GitHub priority labels it hides included", async () => {
    const repo = new FakeRepo();
    for (let n = 1; n <= 3; n++)
      repo.add(`#${n}`, {
        native: { type: "bug", priority: 2, size: "small" },
        labels: n === 1 ? ["bug", "priority: high"] : [],
      });
    const { tracker } = repo.view(NATIVE_SECTION, { hidePriority: true });
    const labels = facetsFor(LABEL_SECTION);
    const retired = [labels.type, labels.priority, labels.size].flatMap((s) =>
      ("labels" in s && s.labels !== null ? s.labels : []).flatMap(
        ([, ls]) => ls,
      ),
    );
    const report = await sweep(tracker, {
      apply: false,
      retired: () => retired,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.listed).toEqual([
      {
        identifier: "#1",
        url: null,
        state: { name: "state backlog", type: "backlog" },
        missing: [],
        retired: ["bug", "priority: high"],
        cursor: "2026-01-01T00:00:00Z|#1",
      },
    ]);
    expect(sweepMarker(report.listed[0] as (typeof report.listed)[0])).toBe(
      "<!-- jig:issue-fields missing=- retired=bug,priority%3A%20high -->",
    );
    expect((await tracker.openPopulation())[0]?.hiddenLabels).toEqual([
      "priority: high",
    ]);
  });
});

it("does not disclose an unclassified upstream response", () => {
  expect(
    failureLine("update #1", new Error("private upstream plaintext")),
  ).toBe("update #1: failed");
});

it("does not move an issue started while its write was paced", async () => {
  const repo = setup();
  const { tracker } = repo.view(LABEL_SECTION);
  const writer = pacedWriter(fakeClock());
  const report = await sweep(tracker, {
    apply: true,
    retired: none,
    writer: {
      get attempts() {
        return writer.attempts;
      },
      async write(what, run) {
        if (what === "move #10 to triage") repo.get("#10").state = "started";
        return writer.write(what, run);
      },
    },
  });
  expect(repo.get("#10").state).toBe("started");
  expect(report.moved).not.toContain("#10");
  expect(report.skipped).toContain("#10");
});

it("shares one census across the pages and started list", async () => {
  const repo = setup();
  const { tracker } = repo.view(LABEL_SECTION);
  const read = tracker.openPopulation;
  // Count at the core boundary by constructing a new withFacets wrapper below.
  const core = {
    ...tracker,
    openPopulation: async () => {
      calls++;
      return read();
    },
  };
  let calls = 0;
  const { withFacets } = await import(
    "../../../../packages/harness/src/shared/tracker/facets/tracker.ts"
  );
  const shared = withFacets(
    core as unknown as import("../../../../packages/harness/src/shared/tracker/facets/tracker.ts").CoreTracker,
    facetsFor(LABEL_SECTION),
    new Set(["type", "priority", "size"]),
  );
  await sweep(shared, {
    apply: false,
    retired: none,
    writer: pacedWriter(fakeClock()),
    limits: { pageSize: 1 },
  });
  expect(calls).toBe(1);
});

it("stops retry sleeps when cancelled and starts no further effect", async () => {
  const cancel = new AbortController();
  let attempts = 0;
  const clock = {
    now: () => 0,
    sleep: async () => {
      cancel.abort();
    },
  };
  const writer = pacedWriter(
    clock,
    { perMinute: 30, retries: 3, maxWaitSec: 600 },
    { signal: cancel.signal },
  );
  await expect(
    writer.write("update #1", async () => {
      attempts++;
      throw Object.assign(new Error("busy"), { retryAfterSec: 10 });
    }),
  ).rejects.toBeDefined();
  expect(attempts).toBe(1);
});

it("retains ownership of a cancelled effect until it settles", async () => {
  const cancel = new AbortController();
  const writer = pacedWriter(fakeClock(), undefined, { signal: cancel.signal });
  let finish: (() => void) | undefined;
  let started: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const effect = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let settled = false;
  const result = writer
    .write("update #1", async (signal) => {
      expect(signal).toBe(cancel.signal);
      started?.();
      await effect;
    })
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  await entered;
  cancel.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  finish?.();
  await result;
  expect(settled).toBe(true);
});

it("forwards the writer cancellation to comment and transition effects", async () => {
  const repo = new FakeRepo();
  repo.add("#2", { labels: labelled("bug", "high", "small") });
  repo.add("#1", { labels: ["bug", "small"] });
  const { tracker } = repo.view(LABEL_SECTION);
  const controller = new AbortController();
  const calls: string[] = [];
  const comment = tracker.postComment;
  tracker.postComment = async (key, body, signal) => {
    expect(signal).toBe(controller.signal);
    calls.push("comment");
    return comment(key, body, signal);
  };
  tracker.transition = async (_key, _state, signal) => {
    expect(signal).toBe(controller.signal);
    calls.push("transition");
    controller.abort();
    signal?.throwIfAborted();
  };
  const report = await sweep(tracker, {
    apply: true,
    retired: none,
    writer: pacedWriter(fakeClock(), undefined, { signal: controller.signal }),
  });
  expect(calls).toEqual(["comment", "transition"]);
  expect(report.moved).toEqual([]);
  expect(report.stopped).not.toBeNull();
});

it("forwards cancellation through comment and eligibility reads", async () => {
  const repo = setup();
  const { tracker } = repo.view(LABEL_SECTION);
  const controller = new AbortController();
  const observed: Array<AbortSignal | undefined> = [];
  const comments = tracker.listComments;
  tracker.listComments = async (key, signal) => {
    observed.push(signal);
    return comments(key, signal);
  };
  tracker.poolIssue = async (_key, signal) => {
    observed.push(signal);
    controller.abort();
    signal?.throwIfAborted();
    throw new Error("unreachable");
  };
  const report = await sweep(tracker, {
    apply: true,
    retired: none,
    writer: pacedWriter(fakeClock(), undefined, { signal: controller.signal }),
  });
  expect(report.moved).toEqual([]);
  expect(repo.writes).toEqual([]);
  expect(observed).toEqual([controller.signal, controller.signal]);
});

describe("the sweep with move: false", () => {
  it("comments on an incomplete todo issue and keeps its state, and a second run neither comments again nor counts it", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const opts = {
      apply: true,
      move: false,
      retired: none,
      limits: { moves: 1 },
    };
    const first = await sweep(tracker, {
      ...opts,
      writer: pacedWriter(fakeClock()),
    });
    expect(first.commented).toEqual(["#10"]);
    expect(first.moved).toEqual([]);
    expect(repo.get("#10").state).toBe("backlog");
    expect(repo.get("#10").comments).toEqual([
      sweepComment(first.listed[0] as (typeof first.listed)[0], false),
    ]);
    expect(repo.get("#10").comments[0]).toContain("left it where it is");
    expect(sweepLines(first)).toContain(
      "commented on 1, moved none (file_issue.sweep.move is false); 0 already commented on; 2 remain",
    );
    // The commented issue stays in the listing; the budget of one goes to the next.
    const second = await sweep(tracker, {
      ...opts,
      writer: pacedWriter(fakeClock()),
    });
    expect(second.listed.map((i) => i.identifier)).toContain("#10");
    expect(second.marked).toEqual(["#10"]);
    expect(second.commented).toEqual(["#11"]);
    const third = await sweep(tracker, {
      ...opts,
      writer: pacedWriter(fakeClock()),
    });
    expect(third.marked).toEqual(["#10", "#11"]);
    expect(third.commented).toEqual(["#15"]);
    expect(repo.get("#15").state).toBe("unstarted");
    expect(repo.writes.map((w) => `${w.kind} ${w.key}`)).toEqual([
      "comment #10",
      "comment #11",
      "comment #15",
    ]);
    const done = await sweep(tracker, {
      ...opts,
      writer: pacedWriter(fakeClock()),
    });
    expect(done.commented).toEqual([]);
    expect(done.marked).toEqual(["#10", "#11", "#15"]);
    expect(repo.writes).toHaveLength(3);
    expect(repo.get("#13").comments).toEqual([]);
  });

  it("reports without --yes and writes nothing", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const report = await sweep(tracker, {
      apply: false,
      move: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(repo.writes).toEqual([]);
    expect(sweepLines(report).at(-1)).toBe(
      "report only: nothing written (--yes comments on them, file_issue.sweep.move being false)",
    );
  });

  it("comments again when what the issue lacks has changed since its marker", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    repo
      .get("#10")
      .comments.push("<!-- jig:issue-fields missing=size -->\nold");
    const report = await sweep(tracker, {
      apply: true,
      move: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
    });
    expect(report.commented).toEqual(["#10", "#11", "#15"]);
    expect(report.marked).toEqual([]);
  });

  it("classifies marked issues past the cap instead of counting them as remaining", async () => {
    const repo = setup();
    const { tracker } = repo.view(LABEL_SECTION);
    const opts = { apply: true, move: false, retired: none };
    await sweep(tracker, {
      ...opts,
      limits: { moves: 3 },
      writer: pacedWriter(fakeClock()),
    });
    const writes = repo.writes.length;
    const again = await sweep(tracker, {
      ...opts,
      limits: { moves: 1 },
      writer: pacedWriter(fakeClock()),
    });
    expect(again.commented).toEqual([]);
    expect(again.marked).toEqual(["#10", "#11", "#15"]);
    expect(repo.writes).toHaveLength(writes);
    expect(sweepLines(again).join("\n")).toContain(
      "3 already commented on; 0 remain",
    );
  });
});

/**
 * `count` todo issues lacking a priority, created in key order, and as many
 * complete ones and one more, so the lacking stay short of the half that
 * reads as a store that stopped answering.
 */
function population(count: number): FakeRepo {
  const repo = new FakeRepo();
  for (let n = 1; n <= count; n++)
    repo.add(`#${n}`, {
      labels: ["bug", "small"],
      createdAt: `2026-01-01T00:00:${String(n).padStart(3, "0")}Z`,
    });
  for (let n = 0; n <= count; n++)
    repo.add(`#${100 + n}`, {
      labels: labelled("bug", "high", "small"),
      createdAt: `2026-01-02T00:00:${String(n).padStart(3, "0")}Z`,
    });
  return repo;
}

/** Comment-only runs that carry the position from one to the next, as a scheduled runner does. */
function positioned(repo: FakeRepo, limits: SweepOptions["limits"]) {
  const { tracker } = repo.view(LABEL_SECTION);
  let after: string | null = null;
  return async (apply = true) => {
    const report = await sweep(tracker, {
      apply,
      move: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
      ...(limits === undefined ? {} : { limits }),
      position: { after },
    });
    after = report.position?.next ?? null;
    return report;
  };
}

describe("the comment-only sweep's read position", () => {
  it("reaches every issue past the read cap in turn, moving none and commenting once", async () => {
    const repo = population(7);
    const run = positioned(repo, { pages: 1, pageSize: 3 });
    const first = await run();
    expect(first.readCapped).toBe(true);
    expect(first.commented).toEqual(["#1", "#2", "#3"]);
    expect(first.position?.nextAfter).toBe("#3");
    expect(sweepLines(first)).toContain(
      "read from the oldest issue; the next run resumes after #3",
    );
    const second = await run();
    expect(second.commented).toEqual(["#4", "#5", "#6"]);
    expect(sweepLines(second)).toContain(
      "read resumed after the position the last run kept; the next run resumes after #6",
    );
    // The end of the population, with no page left: the next run starts
    // again from the oldest, which already carry the marker.
    const third = await run();
    expect(third.listed.map((i) => i.identifier)).toEqual(["#7"]);
    expect(third.commented).toEqual(["#7"]);
    expect(sweepLines(third)).toContain(
      "read resumed after the position the last run kept, reached the end of the population; the next run starts from the oldest issue",
    );
    const fourth = await run();
    expect(fourth.marked).toEqual(["#1", "#2", "#3"]);
    expect(fourth.commented).toEqual([]);
    expect(repo.issues.every((i) => i.state === "backlog")).toBe(true);
    expect(repo.writes.map((w) => w.kind)).toEqual(Array(7).fill("comment"));
    // Round again: nothing is unchanged and uncommented, so nothing is written.
    for (let n = 0; n < 3; n++) await run();
    expect(repo.writes).toHaveLength(7);
  });

  it("goes on from the oldest within a run that reaches the end with pages to spare, reading no issue twice", async () => {
    const repo = population(5);
    const run = positioned(repo, { pages: 3, pageSize: 2, moves: 3 });
    const first = await run();
    expect(first.commented).toEqual(["#1", "#2", "#3"]);
    expect(first.position?.nextAfter).toBe("#3");
    const second = await run();
    expect(second.position?.wrapped).toBe(true);
    expect(second.listed.map((i) => i.identifier)).toEqual([
      "#4",
      "#5",
      "#1",
      "#2",
      "#3",
    ]);
    expect(second.readCapped).toBe(false);
    expect(second.commented).toEqual(["#4", "#5"]);
    expect(second.marked).toEqual(["#1", "#2", "#3"]);
    expect(second.position?.next).toBeNull();
  });

  it("revisits an issue whose missing facets changed when the position comes round to it", async () => {
    const repo = population(4);
    const run = positioned(repo, { pages: 1, pageSize: 2 });
    await run();
    await run();
    expect(repo.writes).toHaveLength(4);
    // #1 loses its type too after its comment.
    repo.get("#1").labels = ["small"];
    const third = await run();
    expect(third.listed.map((i) => i.identifier)).toEqual(["#1", "#2"]);
    expect(third.commented).toEqual(["#1"]);
    expect(repo.get("#1").comments.at(-1)).toStartWith(
      "<!-- jig:issue-fields missing=type,priority -->",
    );
  });

  it("resumes after the last issue it handled when the budget runs out before the read does", async () => {
    const repo = population(5);
    const run = positioned(repo, { pages: 1, pageSize: 4, moves: 2 });
    const first = await run();
    expect(first.commented).toEqual(["#1", "#2"]);
    expect(first.position?.nextAfter).toBe("#2");
    const second = await run();
    expect(second.listed.map((i) => i.identifier)).toEqual(["#3", "#4", "#5"]);
    expect(second.commented).toEqual(["#3", "#4"]);
    expect(second.position?.nextAfter).toBe("#4");
  });

  it("restarts at the issue a refused write stopped on", async () => {
    const repo = population(4);
    const run = positioned(repo, { pages: 2, pageSize: 2 });
    repo.refuse = (w) =>
      w.key === "#3"
        ? Object.assign(new Error("Resource not accessible by integration"), {
            status: 403,
          })
        : null;
    const first = await run();
    expect(first.stopped).not.toBeNull();
    expect(first.commented).toEqual(["#1", "#2"]);
    expect(first.position?.nextAfter).toBe("#2");
    repo.refuse = () => null;
    const second = await run();
    expect(second.listed.map((i) => i.identifier)).toEqual([
      "#3",
      "#4",
      "#1",
      "#2",
    ]);
    expect(second.commented).toEqual(["#3", "#4"]);
    expect(second.marked).toEqual(["#1", "#2"]);
    // The whole population was read and handled: the next run starts from the oldest.
    expect(second.position?.next).toBeNull();
    expect(sweepLines(second)).toContain(
      "read resumed after the position the last run kept, reached the end and went on from the oldest; the next run starts from the oldest issue",
    );
  });

  it("goes on from the oldest in the same run when the position is past every issue", async () => {
    const repo = population(3);
    const { tracker } = repo.view(LABEL_SECTION);
    const report = await sweep(tracker, {
      apply: true,
      move: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
      position: { after: "2026-12-31T00:00:00Z|#99" },
    });
    expect(report.commented).toEqual(["#1", "#2", "#3"]);
    expect(report.readCapped).toBe(false);
    expect(report.position?.next).toBeNull();
  });

  it("keeps the position as it was without --yes, and keeps none when moving", async () => {
    const repo = population(3);
    const { tracker } = repo.view(LABEL_SECTION);
    const after = "2026-01-01T00:00:001Z|#1";
    const report = await sweep(tracker, {
      apply: false,
      move: false,
      retired: none,
      writer: pacedWriter(fakeClock()),
      position: { after },
    });
    expect(report.listed.map((i) => i.identifier)).toEqual(["#2", "#3", "#1"]);
    expect(report.position?.next).toBe(after);
    expect(sweepLines(report)).toContain(
      "read resumed after the position the last run kept, reached the end and went on from the oldest; the position is kept as it was",
    );
    const moving = await sweep(tracker, {
      apply: true,
      retired: none,
      writer: pacedWriter(fakeClock()),
      position: { after },
    });
    expect(moving.position).toBeNull();
    expect(moving.moved).toEqual(["#1", "#2", "#3"]);
  });
});

describe("the sweep's settings", () => {
  it("refuse an explicit null instead of reading it as the default", () => {
    expect(sweepSettings({}).move).toBe(true);
    expect(() => sweepSettings({ file_issue: null })).toThrow();
    expect(() => sweepSettings({ file_issue: { sweep: null } })).toThrow();
    expect(() =>
      sweepSettings({ file_issue: { sweep: { move: null } } }),
    ).toThrow();
    expect(sweepSettings({ file_issue: { sweep: { move: false } } }).move).toBe(
      false,
    );
  });
  it("refuse a timestamp where a mapping belongs", () => {
    const date = new Date("2026-11-12");
    expect(() => sweepSettings({ file_issue: date })).toThrow();
    expect(() => sweepSettings({ file_issue: { sweep: date } })).toThrow();
  });
});
