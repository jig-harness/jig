import { describe, expect, it } from "bun:test";
import { lintTaxonomyText } from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  openCheck,
  type OpenCheckOptions,
  openCheckLines,
  openCheckWriter,
  openComment,
} from "../../../../packages/harness/src/skills/file-issue/lib/open-check.ts";
import { pacedWriter } from "../../../../packages/harness/src/skills/file-issue/lib/pace.ts";
import { FakeRepo, fakeClock, LABEL_SECTION } from "./fake-repo.ts";

const taxonomy = lintTaxonomyText(
  [
    "version: 1",
    "types: [{ id: bug }, { id: epic }]",
    "statuses: [{ id: triage }]",
    "categories:",
    "  - id: area",
    '    prefix: "area:"',
    "    required: true",
    "    not_required_on: [epic]",
    "    labels: [{ id: web }]",
  ].join("\n"),
).taxonomy;

const noArea = ["bug", "priority: high", "small"];
const complete = [...noArea, "area:web"];

function setup(labels: string[], state?: "triage" | "started" | "completed") {
  const repo = new FakeRepo();
  repo.add("#1", { labels });
  // A closed issue's state type, as the adapters report it.
  if (state !== undefined) repo.get("#1").state = state as "closed";
  const { tracker } = repo.view(LABEL_SECTION);
  // The check's own comments read as its credential's.
  const list = tracker.listComments.bind(tracker);
  tracker.listComments = async (key) =>
    (await list(key)).map((c) => ({ ...c, self: true }));
  const clock = fakeClock();
  const check = (over: Partial<OpenCheckOptions> = {}) =>
    openCheck(tracker, {
      key: "#1",
      apply: true,
      move: true,
      settleMs: 0,
      taxonomy,
      epicLabel: "epic",
      writer: pacedWriter(clock),
      clock,
      ...over,
    });
  return { repo, tracker, clock, check };
}

describe("the check at opening", () => {
  it("leaves a complete issue alone", async () => {
    const { repo, check } = setup(complete);
    expect((await check()).outcome).toBe("complete");
    expect(repo.writes).toEqual([]);
  });

  it("moves an issue lacking a required category to triage, comment first", async () => {
    const { repo, check } = setup(noArea);
    const report = await check();
    expect(report).toMatchObject({ outcome: "moved", missing: ["area"] });
    expect(repo.writes.map((w) => w.kind)).toEqual(["comment", "transition"]);
    expect(repo.get("#1").state).toBe("triage");
    expect(repo.get("#1").comments).toEqual([openComment(["area"], true)]);
    expect(openComment(["priority", "area"], true)).toContain(
      "It has no priority, no area label.",
    );
  });

  it.each([2, 3])(
    "acts on the remaining gaps when priority is set before guarded read %i",
    async (changeAt) => {
      const { repo, tracker, check } = setup(["bug", "small"]);
      const read = tracker.poolIssue.bind(tracker);
      let reads = 0;
      tracker.poolIssue = async (key) => {
        if (++reads === changeAt) repo.get(key).labels = noArea;
        return read(key);
      };
      expect(await check()).toMatchObject({
        outcome: "moved",
        missing: ["area"],
      });
      expect(repo.get("#1").comments.at(-1)).toBe(openComment(["area"], true));
      expect(repo.writes.map((w) => w.kind)).toEqual(
        changeAt === 2
          ? ["comment", "transition"]
          : ["comment", "comment", "transition"],
      );
    },
  );

  it("skips the move when the issue has all required fields after the notice", async () => {
    const { repo, tracker, check } = setup(noArea);
    const post = tracker.postComment.bind(tracker);
    tracker.postComment = async (key, body, signal) => {
      const result = await post(key, body, signal);
      repo.get(key).labels = complete;
      return result;
    };
    expect(await check()).toMatchObject({ outcome: "changed", missing: [] });
    expect(repo.writes.map((w) => w.kind)).toEqual(["comment"]);
  });

  it("names the facets an issue lacks before its labels, never its content", async () => {
    const { check } = setup([]);
    const report = await check({ apply: false });
    expect(report.missing).toEqual(["type", "priority", "size", "area"]);
    expect(openCheckLines(report).join("\n")).not.toContain("title of");
  });

  it("asks no size or area of an epic where the taxonomy lifts them", async () => {
    const { tracker, check } = setup(["feature", "epic", "priority: low"]);
    const read = tracker.poolIssue.bind(tracker);
    tracker.poolIssue = async (key) => {
      const got = await read(key);
      return got === null ? null : { ...got, isEpic: true };
    };
    expect((await check({ apply: false })).outcome).toBe("complete");
  });

  it("reads again until a filing that sets fields late is complete", async () => {
    const { repo, clock, check } = setup([]);
    const sleep = clock.sleep.bind(clock);
    clock.sleep = async (ms, signal) => {
      repo.get("#1").labels = complete;
      await sleep(ms, signal);
    };
    expect((await check({ settleMs: 60_000 })).outcome).toBe("complete");
    expect(repo.writes).toEqual([]);
  });

  it("judges an issue still incomplete once the settle time has passed", async () => {
    const { repo, clock, check } = setup([]);
    const writesAtSleep: number[] = [];
    const sleep = clock.sleep.bind(clock);
    clock.sleep = async (ms, signal) => {
      writesAtSleep.push(repo.writes.length);
      await sleep(ms, signal);
    };
    expect((await check({ settleMs: 40_000 })).outcome).toBe("moved");
    expect(clock.slept).toEqual([15_000, 15_000, 10_000]);
    expect(writesAtSleep).toEqual([0, 0, 0]);
  });

  it.each(["triage", "started", "completed"] as const)(
    "writes nothing to an issue that is %s",
    async (state) => {
      const { repo, check } = setup([], state);
      expect((await check()).outcome).toBe(
        state === "completed" ? "closed" : state,
      );
      expect(repo.writes).toEqual([]);
    },
  );

  it("only comments, once, where the sweep moves nothing", async () => {
    const { repo, check } = setup(noArea);
    expect((await check({ move: false })).outcome).toBe("commented");
    expect((await check({ move: false })).outcome).toBe("marked");
    expect(repo.writes.map((w) => w.kind)).toEqual(["comment"]);
  });

  it("posts its notice though an outsider wrote the marker", async () => {
    const { repo, tracker, check } = setup(noArea);
    tracker.listComments = async () => [
      { body: openComment(["area"], false), authorAssociation: "NONE" },
    ];
    expect((await check({ move: false })).outcome).toBe("commented");
    expect(repo.writes.map((w) => w.kind)).toEqual(["comment"]);
  });

  it("stops rather than wait out a long Retry-After", async () => {
    const clock = fakeClock();
    const refused = Object.assign(new Error("slow down"), {
      unavailable: true,
      retryAfterSec: 120,
    });
    await expect(
      openCheckWriter(0, clock).write("comment on #1", () =>
        Promise.reject(refused),
      ),
    ).rejects.toThrow("comment on #1");
    expect(clock.slept).toEqual([]);
  });

  it("writes nothing without --yes", async () => {
    const { repo, check } = setup([]);
    expect((await check({ apply: false })).outcome).toBe("incomplete");
    expect(repo.writes).toEqual([]);
  });
});
