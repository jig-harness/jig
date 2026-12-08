/**
 * A whole-batch question whose anchor an open pull request carries, through
 * the tick's order: the plan keeps the members its pass never claimed
 * waiting on the question and launches none; the answer releases them,
 * keeps the continuation and reads done, the anchor untouched; the next
 * pickup of a member takes the continuation, and while that pickup lives it
 * holds the rest of the scope.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionDigest } from "../../shared/decisions/digest.ts";
import type { ParkedDecision } from "../../shared/decisions/park.ts";
import { ok } from "../../shared/outcome.ts";
import { bodyLinker } from "../../skills/do-item/scripts/lib/linked-pr.ts";
import { numberKeys } from "../../skills/do-item/scripts/lib/tracker/keys.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { CommentLike } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import { pickupHold, releaseEnded } from "../lib/actions/pickup-hold.ts";
import { startWithAnswer } from "../lib/actions/pickup.ts";
import { carrierInput } from "../lib/carried-pr.ts";
import { DEFAULT_LABELS } from "../lib/labels.ts";
import {
  type LaunchRecord,
  type ReadRecord,
  readEnded,
  readLaunches,
  recordExit,
  writeRecord,
} from "../lib/launches.ts";
import { stationContextOf } from "../lib/line-station.ts";
import { planPickups } from "../lib/plan-pickups.ts";
import type { SharedContext } from "../lib/shared-launches.ts";
import { closeStateDb } from "../lib/state.ts";
import { actedAnswer, CONTINUATION_STEP } from "../lib/station-answer-store.ts";
import { settleStationAnswers } from "../lib/station-answers.ts";
import { stationPorts } from "../lib/station-ports.ts";
import type {
  DispatchSection,
  DrivenPr,
  LaunchOutcome,
  WantedItem,
} from "../lib/types.ts";
import { BRANCH, idleSessions } from "./ended-pickup-fixtures.ts";
import { SLUG } from "./fixtures.ts";
import { report as reportOf } from "./line-fixtures.ts";

const NOW = Date.parse("2026-11-14T17:14:00Z");
const HOUR = 3_600_000;
const URL = `https://github.com/${SLUG}/pull/31`;
const RECORD = "20261114T145000Z-abcdef12";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "batch-continuation-flow-"));
  dirs.push(dir);
  return dir;
}

/** The ended batch of #12, #13 and #14 whose pass claimed only its anchor #12 and asked a question naming no member. */
async function questionedBatch(dir: string): Promise<ReadRecord[]> {
  writeRecord(
    {
      version: 1,
      id: RECORD,
      token: "t",
      account: "a",
      action: "pickup",
      repo: SLUG,
      repoPath: "/work/example-repo",
      configDir: "/tmp",
      facts: "f",
      vendor: "claude",
      item: "#12",
      pr: null,
      workspace: { id: "repo-1::12", path: "/work/example-repo-12" },
      createdAt: "2026-11-14T14:50:00.000Z",
      wallBackoffMs: 0,
      replaces: null,
      attempts: [],
      released: false,
      claimedItems: ["#12"],
      batchItems: ["#12", "#13", "#14"].map((key) => ({ key, person: "alex" })),
    } as unknown as LaunchRecord,
    dir,
  );
  recordExit(
    RECORD,
    {
      at: "2026-11-14T14:54:00Z",
      code: 0,
      signal: null,
      said: "Question: Should the batch follow the shared approach?\n",
    },
    dir,
  );
  return (await readLaunches(dir)).records;
}

const LIVE: DrivenPr = {
  number: 31,
  url: URL,
  title: "issue 12",
  head: BRANCH,
  class: "driven",
  why: "",
  evidence: {},
};

function wanted(key: string, state = "Backlog"): WantedItem {
  return {
    key,
    title: `issue ${key}`,
    url: null,
    state,
    assignee: "alex",
    assignedBy: "writer",
  };
}

/** The tick's plan with open pull request #31 carrying the anchor #12, in a repository that names no pr_open state. */
function plan(launches: ReadRecord[]) {
  const prs = [
    {
      number: 31,
      url: URL,
      headRefName: BRANCH,
      body: "Closes #12",
      crossRepository: false,
      closing: [{ number: 12, repository: SLUG }],
    },
  ];
  return planPickups({
    slug: SLUG,
    section: {
      stalledAfterMs: HOUR / 2,
      blockedAfterMs: HOUR,
    } as DispatchSection,
    pickups: [wanted("#13"), wanted("#14")],
    claimed: [wanted("#12", "In Progress")],
    sessions: idleSessions,
    launches,
    idleSince: new Map([["#12", NOW - 2 * HOUR]]),
    nowMs: NOW,
    prOpen: {
      prs,
      prOpen: () => null,
      owner: true,
      pickup: true,
      links: (body, key) =>
        bodyLinker(key, {
          repository: SLUG,
          keySource: "(?<![\\w&#])#[1-9]\\d*(?!\\w)",
          trackerRepository: SLUG,
        })(body),
      carried: carrierInput({
        prs,
        rules: {
          keys: numberKeys(SLUG),
          branchPattern: "{key_lower}-{slug}",
          repository: SLUG,
          issueRepository: SLUG,
        },
        drives: [LIVE],
        read: new Set([31]),
        nowMs: NOW,
      }),
    },
  });
}

const option = (id: string, name: string) => ({
  id,
  name,
  summary: `${name}.`,
  pay: ["It costs time."],
});

const decision: ParkedDecision = {
  schema: "parked-decision/v1",
  class: "scope",
  call: {
    id: "a",
    question: "Should the batch follow the shared approach?",
    options: [
      option("shared", "Follow the shared approach"),
      option("own", "Let each member choose"),
    ],
    recommended: "shared",
    why: "The members change the same module.",
  },
  steps: [],
  alreadyDone: "The pass read every member.",
};
const digest = decisionDigest(decision);

const answer: CommentLike = {
  author: "Dana Lee",
  association: "MEMBER",
  authorRepositoryWriter: true,
  at: "2026-11-14T17:30:00Z",
  editedAt: null,
  url: "https://linear.app/acme/issue/12/x#comment-1",
  body: `answer pickup: approve [${digest}]`,
};

/** A tracker reading the anchor in progress and the members unclaimed; `moved` lists its moves. */
function tracker(): { tracker: Tracker; moved: string[] } {
  const moved: string[] = [];
  return {
    moved,
    tracker: {
      getIssue: async (key: string) => ({
        identifier: key,
        nativeType: null,
        state:
          key === "#12"
            ? { name: "In Progress", type: "started" }
            : { name: "Backlog", type: "backlog" },
      }),
      stateName: () => null,
      transition: async (key: string, state: string) => {
        moved.push(`${key} ${state}`);
      },
    } as unknown as Tracker,
  };
}

const started = (async () =>
  ({
    target: "#13",
    action: "pickup",
    outcome: "launched",
    account: "a",
    record: null,
    detail: "launched",
  }) as LaunchOutcome) as unknown as Parameters<typeof startWithAnswer>[4];

/** The pickup of #13 a later tick makes, live while its session runs. */
function memberPickup(): LaunchRecord {
  return {
    id: "20261114T180000Z-member13",
    repo: SLUG,
    item: "#13",
    action: "pickup",
    account: "a",
    attempts: [],
    released: false,
  } as unknown as LaunchRecord;
}

describe("a whole-batch question behind a carried anchor, through the tick's order", () => {
  it("keeps the members waiting, releases them on the answer, and hands the option to the next pickup of one", async () => {
    const dir = root();
    const records = await questionedBatch(dir);

    // The plan raises the question on the anchor and launches no member.
    const first = plan(records);
    const question = first.actions.find((a) => a.cause === "pickup-question");
    expect(question?.target).toBe("#12");
    expect(first.actions.filter((a) => a.stage === "pickup")).toEqual([]);
    releaseEnded(
      records,
      SLUG,
      new Set(["#12", "#13", "#14"]),
      new Set(["#12"]),
      new Set(["#13", "#14"]),
      dir,
    );
    expect(readEnded(RECORD, dir)?.record.releasedItems).toBeUndefined();

    // A person answers; the tick continues the question on the members.
    if (question === undefined) throw new Error("no question was raised");
    const t = tracker();
    const ports = {
      ...stationPorts({
        repo: {
          path: "/work/example-repo",
          slug: SLUG,
          defaultBranch: "main",
        },
        enabled: new Set(["pickup"]),
        section: {
          states: ["todo"],
          labels: { ...DEFAULT_LABELS, enabled: false },
        } as unknown as DispatchSection,
        shared: {} as SharedContext,
        login: "drive-bot",
        tracker: t.tracker,
        issueRepository: SLUG,
        links: {
          itemsOf: () => null,
          prsOf: (item) => (item === "#12" ? [{ number: 31, url: URL }] : []),
        },
        sessions: async () => ({ ok: true, source: "test", workspaces: [] }),
        root: dir,
      }),
      trackerComments: async () =>
        ok({ comments: [answer], own: { name: "Jig Factory", comments: [] } }),
    };
    const report = reportOf({
      actions: [
        {
          ...question,
          framed: { decision, digest, at: "2026-11-14T15:00:00.000Z" },
        },
      ],
    });
    await settleStationAnswers(
      SLUG,
      report,
      stationContextOf(SLUG, {
        tracker: { adapter: "linear" },
        links: { itemsOf: () => null, prsOf: () => [] },
      }),
      ports,
      dir,
    );
    expect(report.actions[0]?.answered?.acted).toMatchObject({
      outcome: "done",
      detail: expect.stringContaining("released #13, #14"),
    });
    const after = readEnded(RECORD, dir)?.record;
    expect(after?.releasedItems).toEqual(["#13", "#14"]);
    expect(after?.released).toBe(false);
    expect(t.moved).toEqual([]);

    // The next plan launches the members; the first launch takes the continuation.
    const next = plan((await readLaunches(dir)).records);
    // The answered question is not raised again while the anchor stays carried.
    expect(next.actions.filter((a) => a.cause === "pickup-question")).toEqual(
      [],
    );
    expect(
      next.quiet.filter((q) => q.why.includes("waits on the question")),
    ).toEqual([]);
    expect(
      next.actions.filter((a) => a.stage === "pickup").map((a) => a.target),
    ).toEqual(["#13", "#14"]);
    const launched = memberPickup();
    await startWithAnswer(
      { root: dir } as ApplyState,
      launched,
      undefined,
      [] as never,
      started,
    );
    expect(launched.answered).toMatchObject({
      step: CONTINUATION_STEP,
      scope: ["#13", "#14"],
      anchor: "#12",
      carriedBy: "open pull request #31",
    });
    const row = {
      repo: SLUG,
      target: "#12",
      key: "pickup",
      digest,
      answer: `${answer.url} ${answer.at}`,
    };
    expect(actedAnswer(row, dir)?.detail).toContain(
      `handed to pickup ${launched.id} of #13`,
    );
    expect(readEnded(RECORD, dir)?.record.releasedItems).not.toContain("#12");
  });
});

describe("a whole-batch answer while a member is held", () => {
  it("is not taken until the member is free, then releases every member", async () => {
    const dir = root();
    const records = await questionedBatch(dir);
    const question = plan(records).actions.find(
      (a) => a.cause === "pickup-question",
    );
    if (question === undefined) throw new Error("no question was raised");
    let sessions: Parameters<typeof stationPorts>[0]["sessions"] =
      async () => ({
        ok: true,
        source: "test",
        workspaces: [
          {
            ...(idleSessions.ok ? idleSessions.workspaces[0] : {}),
            items: ["#13"],
            agents: [{ state: "working" }],
          },
        ] as never,
      });
    const ports = {
      ...stationPorts({
        repo: {
          path: "/work/example-repo",
          slug: SLUG,
          defaultBranch: "main",
        },
        enabled: new Set(["pickup"]),
        section: {
          states: ["todo"],
          labels: { ...DEFAULT_LABELS, enabled: false },
        } as unknown as DispatchSection,
        shared: {} as SharedContext,
        login: "drive-bot",
        tracker: tracker().tracker,
        issueRepository: SLUG,
        links: {
          itemsOf: () => null,
          prsOf: (item) => (item === "#12" ? [{ number: 31, url: URL }] : []),
        },
        sessions: () => sessions(),
        root: dir,
      }),
      trackerComments: async () =>
        ok({ comments: [answer], own: { name: "Jig Factory", comments: [] } }),
    };
    const settle = async () => {
      const report = reportOf({
        actions: [
          {
            ...question,
            framed: { decision, digest, at: "2026-11-14T15:00:00.000Z" },
          },
        ],
      });
      await settleStationAnswers(
        SLUG,
        report,
        stationContextOf(SLUG, {
          tracker: { adapter: "linear" },
          links: { itemsOf: () => null, prsOf: () => [] },
        }),
        ports,
        dir,
      );
      return report.actions[0]?.answered?.acted;
    };
    const waiting = await settle();
    expect(waiting?.outcome).toBeNull();
    expect(readEnded(RECORD, dir)?.record.releasedItems).toBeUndefined();
    sessions = async () => ({ ok: true, source: "test", workspaces: [] });
    expect(await settle()).toMatchObject({
      outcome: "done",
      detail: expect.stringContaining("released #13, #14"),
    });
  });
});

describe("a live pickup that took a continuation", () => {
  it("holds the rest of its scope from the pool while it runs, and frees it once it ends without claiming it", async () => {
    const dir = root();
    const batch = (await questionedBatch(dir))[0];
    if (batch === undefined) throw new Error("the batch did not read");
    batch.record.releasedItems = ["#13", "#14"];
    const record = {
      ...memberPickup(),
      answered: {
        question: "q?",
        option: "Follow the shared approach",
        recommended: true,
        changes: "",
        costs: "",
        by: "Dana Lee",
        url: answer.url,
        step: CONTINUATION_STEP,
        scope: ["#13", "#14"],
        anchor: "#12",
        carriedBy: "open pull request #31",
      },
    } as LaunchRecord;
    const live = {
      record,
      state: { kind: "pending" },
    } as unknown as ReadRecord;
    expect(pickupHold("#14", [batch, live])).toMatchObject({
      kind: "held",
      why: expect.stringContaining("whose scope names #14"),
    });
    const ended = {
      record: { ...record, claimedItems: ["#13"] },
      state: {
        kind: "ended",
        exit: { at: "2026-11-14T19:00:00Z", code: 0, signal: null },
        process: null,
      },
      result: "done",
    } as unknown as ReadRecord;
    expect(pickupHold("#14", [batch, ended]).kind).toBe("none");
  });
});
