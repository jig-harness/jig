// Scope: what a refreshed snapshot may change while an agent works. The last
// question before a proposal lets a follow-up outlive the ordinary changes
// after a merge and refuses every other change by its fields' names alone; the
// comparison itself is held to the less ordinary cases.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { RequestLimited } from "../../../packages/dispatcher/src/host/request-limit.ts";
import {
  LOOK_MS,
  lastLook,
} from "../../../packages/dispatcher/src/host/unread.ts";
import {
  confirm,
  REFRESH_MS,
  waitAfter,
} from "../../../packages/harness/src/confirm.ts";
import { staleFacts } from "../../../packages/harness/src/evidence.ts";
import { Inbox } from "../../../packages/harness/src/inbox.ts";
import type {
  Prepared,
  Session,
} from "../../../packages/harness/src/prepare.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { refuse } from "../../../packages/harness/src/refusal.ts";
import {
  readSnapshot,
  type Snapshot,
} from "../../../packages/harness/src/snapshot.ts";
import {
  FOLLOWUP_COMMENTS,
  MAX_SNAPSHOT_COMMENTS,
} from "../../../packages/protocol/src/snapshot-comments.ts";
import { isWorkerSnapshotFile } from "../../../packages/protocol/src/worker-files.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { git } from "./git-fixture.ts";
import type { AuthorTrust } from "../../../packages/protocol/src/author-trust.ts";
import {
  BASE,
  type Frame,
  HEAD,
  MERGE,
  message,
  newAttempt,
} from "./session.ts";

type Fields = Record<string, unknown>;

const TAKEN_AT = 1_765_900_000_500;
const comment = (body: string, createdAtMs: number) => ({
  author: "someone",
  body,
  createdAtMs,
});
const EARLIER = comment("An earlier word", TAKEN_AT - 60_000);
/** A forge tells the time of a comment to the second. */
const LATER = comment("A later word", TAKEN_AT - 500);
const PULL = {
  prNumber: 7,
  branch: "jig/feat-7",
  headSha: HEAD,
  baseSha: BASE,
  mergeSha: MERGE,
  mergeableState: "unknown" as const,
};
const TRACKER = {
  sourceInstanceId: "forge",
  itemId: "12",
  state: "open",
  labels: ["area:app"],
  title: "Say hello",
  body: "Please",
  comments: [EARLIER],
};

const ORDERS = {
  followup: {
    kind: "followup.execute",
    own: { prNumber: 7, mergeSha: MERGE, owedArms: ["tracker"] },
    pr: PULL,
  },
  pickup: {
    kind: "pickup.execute",
    own: { itemId: "12", baseSha: BASE },
    pr: undefined,
  },
  "repair round": {
    kind: "ci.repair",
    own: {
      prNumber: 7,
      branch: "jig/feat-7",
      headSha: HEAD,
      failedChecks: ["test"],
    },
    pr: PULL,
  },
};

describe("evidence that is refreshed before a proposal", () => {
  let scratch: string;
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "jig-refresh-"));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** What the harness makes of a refresh that names a changed tracker item and
   * pull request: nothing when the proposal may be made. */
  const endingAfter = async (
    what: keyof typeof ORDERS,
    tracker: Fields,
    pull: Fields = {},
    /** What the dispatcher answers first, one after the other. */
    first: readonly Frame[] = [],
    /** What comes beside an answer. */
    beside: readonly Frame[] = [],
    /** All that comes after each question, by the questions so far, instead. */
    answers?: (
      asked: readonly string[],
      updated: (tracker: Fields, replyTo?: string) => Frame,
    ) => readonly Frame[],
  ) => {
    const { kind, own, pr } = ORDERS[what];
    const attempt = newAttempt({ scratch }, Bun.randomUUIDv7());
    const taken = { observedAtMs: TAKEN_AT, pr, tracker: TRACKER };
    const delivery = attempt.deliver("evidence.json", taken);
    const order = attempt.orderOf(kind, {
      ...own,
      snapshot: delivery,
    }) as unknown as Order;
    const snapshot = readSnapshot(attempt.root, order.payload.snapshot, order);
    if (!snapshot.ok) throw new Defect(snapshot.reason);
    const input = new PassThrough();
    const inbox = new Inbox(input, 1 << 16);
    const errors = [...first];
    const ids: string[] = [];
    const updated = (changed: Fields, replyTo = ids.at(-1) ?? ""): Frame => ({
      ...message("worker.evidence.updated", {
        workId: "w7",
        attempt: 3,
        snapshot: attempt.deliver(`${Bun.randomUUIDv7()}.json`, {
          ...taken,
          snapshotId: "2".repeat(32),
          evidenceRevision: 82,
          observedAtMs: TAKEN_AT + 60_000,
          pr: pr && { ...pr, ...pull },
          tracker: { ...TRACKER, ...changed },
        }),
      }),
      replyTo,
    });
    const session = {
      inbox,
      root: attempt.root,
      say: () => undefined,
      write: async (asked: string, body: string) => {
        expect(asked).toBe("worker.evidence.refresh");
        ids.push(JSON.parse(body).id);
        const frames = answers?.(ids, updated) ?? [
          { ...(errors.shift() ?? updated(tracker)), replyTo: ids.at(-1) },
          ...beside,
        ];
        for (const frame of frames) input.write(`${JSON.stringify(frame)}\n`);
        return { ok: true, value: undefined };
      },
    } as unknown as Session;
    const prepared = { snapshot: snapshot.value } as unknown as Prepared;
    return confirm(order, prepared, session, join(attempt.root, "git"));
  };

  const refusal = (fields: string) =>
    refuse(
      "stale-revision",
      `the evidence changed while the work was done: ${fields}`,
    );

  test("a follow-up is proposed after a new comment and another mergeable state", async () => {
    expect(
      await endingAfter(
        "followup",
        { comments: [EARLIER, LATER] },
        { mergeableState: "clean" },
      ),
    ).toBeUndefined();
  });

  // The whole refusal is compared, so nothing the evidence says is in it.
  test.each([
    ["another state", { state: "closed" }, "tracker.state"],
    [
      "a changed earlier comment",
      { comments: [{ ...EARLIER, body: "Another word" }] },
      "tracker.comments",
    ],
    [
      "a new hold label",
      { labels: ["area:app", "jig:hold"] },
      "tracker.labels",
    ],
    [
      "several changes at once",
      { state: "closed", title: "Other", comments: [EARLIER, LATER] },
      "tracker.state, tracker.title",
    ],
  ])(
    "a follow-up is refused after %s, by the fields' names",
    async (_, tracker, fields) => {
      expect(await endingAfter("followup", tracker)).toEqual(refusal(fields));
    },
  );

  test.each(["pickup", "repair round"] as const)(
    "a %s is refused after a new comment",
    async (what) => {
      expect(await endingAfter(what, { comments: [EARLIER, LATER] })).toEqual(
        refusal("tracker.comments"),
      );
    },
  );

  const unread = (retryMs?: number) =>
    message("error", {
      code: "dependency-unavailable",
      reason: "The Hub could not read the review threads: rate-limited",
      ...(retryMs === undefined ? {} : { retryMs }),
    });

  test("a follow-up waits for evidence that cannot be read, and is judged by what it then says", async () => {
    const twice = [unread(0), unread(0)];
    expect(await endingAfter("followup", {}, {}, twice)).toBeUndefined();
    expect(
      await endingAfter("followup", { state: "closed" }, {}, [unread(0)]),
    ).toEqual(refusal("tracker.state"));
  });

  test.each([
    ["names no time", unread()],
    ["comes back after the deadline", unread(120_000)],
  ])(
    "a follow-up whose evidence %s is refused without a word of a change",
    async (_, error) => {
      expect(await endingAfter("followup", {}, {}, [error])).toEqual(
        refuse(
          "dependency-unavailable",
          "the dispatcher could not refresh the evidence (dependency-unavailable: The Hub could not read the review threads: rate-limited)",
        ),
      );
    },
  );

  test("a late answer to an earlier look is not taken for the next one", async () => {
    const closed = { state: "closed" };
    // Nobody answers the first look in time. The word on it, that the issue is
    // closed, comes with the answer to the second, and the other way round.
    const endingWith = (late: Fields, answer: Fields) =>
      endingAfter("followup", {}, {}, [], [], ([first, second], updated) =>
        second ? [updated(late, first), updated(answer, second)] : [],
      );
    expect(
      await Promise.all([endingWith(closed, {}), endingWith({}, closed)]),
    ).toEqual([undefined, refusal("tracker.state")]);
  }, 60_000);

  test.each([2, 60, 720])(
    "ten looks reach up to the deadline of a run of %d minutes",
    (minutes) => {
      let leftMs = minutes * 60_000;
      const waits: number[] = [];
      for (let look = 1; look < 10; look += 1) {
        const waitMs = waitAfter(look, 5_000, leftMs);
        waits.push(waitMs);
        leftMs -= waitMs;
      }
      // The last look has its own five seconds.
      expect(leftMs).toBe(REFRESH_MS);
      expect(waits.toSorted((a, b) => a - b)).toEqual(waits);
    },
  );

  test("the host's look limit stays below the worker's wait and ends a slow look as unread", async () => {
    expect(LOOK_MS).toBeLessThan(REFRESH_MS);
    expect(LOOK_MS).toBeLessThanOrEqual(4_000);
    expect(REFRESH_MS).toBeLessThanOrEqual(5_000);

    let tick = 10_000;
    const overdue = lastLook(
      async () => {
        tick += LOOK_MS + 1;
        return "stale";
      },
      () => 60_000,
      () => tick,
    );
    await expect(overdue.refresh()).rejects.toBeInstanceOf(RequestLimited);

    const short = lastLook(
      async (over) => {
        await new Promise((resolve) =>
          over.addEventListener("abort", resolve, { once: true }),
        );
        throw new RequestLimited("timed out");
      },
      () => 50,
    );
    await expect(short.refresh()).rejects.toBeInstanceOf(RequestLimited);
  });

  test("an answer to a question that nobody asked ends the session", async () => {
    expect(
      await endingAfter("followup", {}, {}, [], [], (_, updated) => [
        updated({}, "another"),
      ]),
    ).toEqual({
      broken: refuse("invalid-request", "the answer is to another refresh"),
    });
  });

  test("a refresh that the Hub refuses as stale is a change", async () => {
    const stale = message("error", { code: "stale-revision", reason: "held" });
    expect(await endingAfter("followup", {}, {}, [stale])).toEqual(
      refusal("held"),
    );
  });

  test("a cancel ends the wait for evidence", async () => {
    const cancel = [
      message("worker.cancel", {
        workId: "w7",
        attempt: 3,
        reason: "work-stopped",
        cleanupDeadlineAtMs: Temporal.Now.instant().epochMilliseconds + 1_000,
      }),
    ];
    expect(
      await endingAfter("followup", {}, {}, [unread(50_000)], cancel),
    ).toMatchObject({ exit: expect.any(Number) });
  });
});

describe("the facts a follow-up does not outlive", () => {
  let repo: string;
  const commits = { custom: "", none: "", invalid: "" };
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "jig-evidence-"));
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    const commit = () => {
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", "change"]);
      return git(repo, ["rev-parse", "HEAD"]);
    };
    commits.none = commit();
    mkdirSync(join(repo, ".config"));
    const config = join(repo, ".config", "jig.yaml");
    writeFileSync(config, "ci:\n  hold_label: ops:wait\n");
    commits.custom = commit();
    writeFileSync(config, "ci: [\n");
    commits.invalid = commit();
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  const taken: Snapshot = {
    snapshotId: "1".repeat(32),
    workId: "w7",
    repo: "acme/app",
    evidenceRevision: 81,
    authorityGeneration: 7,
    observedAtMs: TAKEN_AT,
    pr: PULL,
    tracker: TRACKER,
  };
  const followup = (mergeSha: string) =>
    ({ kind: "followup.execute", payload: { mergeSha } }) as unknown as Order;
  const stale = (
    after: Partial<Snapshot>,
    before: Snapshot = taken,
    mergeSha = commits.none,
  ) =>
    staleFacts(
      followup(mergeSha),
      before,
      { ...before, evidenceRevision: 82, ...after },
      join(repo, ".git"),
    );
  const labelled = (...labels: string[]) => ({
    tracker: { ...TRACKER, labels },
  });
  const commented = (
    ...comments: (typeof EARLIER & { authorTrust?: AuthorTrust })[]
  ) => ({
    tracker: { ...TRACKER, comments },
  });

  test("an unchanged snapshot stands, and an older one does not", () => {
    expect(stale({})).toEqual([]);
    expect(stale({ evidenceRevision: 80 })).toEqual(["evidenceRevision"]);
  });

  test("facts that nobody named as harmless still count", () => {
    expect(
      stale({
        pr: { ...PULL, baseSha: HEAD, headSha: BASE, mergeSha: BASE },
        threads: [],
      }).sort(),
    ).toEqual(["pr.baseSha", "pr.headSha", "pr.mergeSha", "threads"]);
    expect(stale({ tracker: { ...TRACKER, body: "Other" } })).toEqual([
      "tracker.body",
    ]);
    const { tracker: _none, ...untracked } = taken;
    expect(stale({ tracker: TRACKER }, untracked)).toEqual(["tracker"]);
  });

  test("labels count when they are the hold labels of the merge commit", () => {
    const { custom, invalid } = commits;
    expect(stale(labelled("size:m"))).toEqual([]);
    expect(stale(labelled("area:app", "ci:hold"))).toEqual(["tracker.labels"]);
    expect(stale(labelled("ops:wait"), taken, custom)).toEqual([
      "tracker.labels",
    ]);
    expect(stale(labelled("ci:hold"), taken, custom)).toEqual([]);
    const held = { ...taken, ...labelled("jig:hold") };
    expect(stale(labelled(), held)).toEqual(["tracker.labels"]);
    // Nobody can tell then which labels hold.
    expect(stale(labelled("size:m"), taken, invalid)).toEqual([
      "tracker.labels",
    ]);
    expect(stale(labelled("size:m"), taken, "0".repeat(40))).toEqual([
      "tracker.labels",
    ]);
  });

  test("a hold label counts in any case, and its case alone is no change", () => {
    expect(stale(labelled("area:app", "CI:Hold"))).toEqual(["tracker.labels"]);
    expect(stale(labelled("Ops:Wait"), taken, commits.custom)).toEqual([
      "tracker.labels",
    ]);
    const held = { ...taken, ...labelled("Jig:Hold") };
    expect(stale(labelled(), held)).toEqual(["tracker.labels"]);
    expect(stale(labelled("jig:hold"), held)).toEqual([]);
  });

  test("comments may be added in either order, and not removed", () => {
    expect(stale(commented(LATER, EARLIER))).toEqual([]);
    expect(stale(commented(LATER))).toEqual(["tracker.comments"]);
    const { comments: _none, ...silent } = TRACKER;
    expect(stale(commented(LATER), { ...taken, tracker: silent })).toEqual([]);
  });

  test("a comment dated before the snapshot is no new one", () => {
    const edited = comment("Edited", TAKEN_AT - 30_000);
    expect(stale(commented(EARLIER, edited))).toEqual(["tracker.comments"]);
  });

  test("a level of trust that changes is no change of the evidence", () => {
    const known = { ...EARLIER, authorTrust: "writer" as const };
    const before = { ...taken, ...commented(known) };
    for (const authorTrust of ["unknown", "outside"] as const)
      expect(stale(commented({ ...known, authorTrust }), before)).toEqual([]);
    expect(stale(commented(EARLIER), before)).toEqual([]);
  });

  test("a snapshot takes as many comments as the window is made for", () => {
    const holding = (length: number) => ({
      ...taken,
      ...commented(...Array.from({ length }, () => EARLIER)),
    });
    expect(isWorkerSnapshotFile(holding(MAX_SNAPSHOT_COMMENTS))).toBe(true);
    expect(isWorkerSnapshotFile(holding(MAX_SNAPSHOT_COMMENTS + 1))).toBe(
      false,
    );
  });

  test("an edit at the start of a full comment window is stale", () => {
    const window = Array.from({ length: FOLLOWUP_COMMENTS }, (_, at) =>
      comment(`Word ${at}`, LATER.createdAtMs),
    );
    const full = { ...taken, ...commented(...window) };
    const edited = comment("Edited", LATER.createdAtMs);
    expect(stale(commented(edited, ...window.slice(1)), full)).toEqual([
      "tracker.comments",
    ]);
  });

  test("a full window of comments is stale if an original comment disappears", () => {
    const window = Array.from({ length: FOLLOWUP_COMMENTS }, (_, at) =>
      comment(`Word ${at}`, TAKEN_AT - 100_000 + at * 1_000),
    );
    const full = { ...taken, ...commented(...window) };
    expect(stale(commented(...window.slice(1), LATER), full)).toEqual([
      "tracker.comments",
    ]);
    expect(stale(commented(...window.toSpliced(5, 1), LATER), full)).toEqual([
      "tracker.comments",
    ]);
    expect(stale(commented(...window.slice(1)), full)).toEqual([
      "tracker.comments",
    ]);
    expect(stale(commented(...window.slice(2), LATER), full)).toEqual([
      "tracker.comments",
    ]);
  });
});
