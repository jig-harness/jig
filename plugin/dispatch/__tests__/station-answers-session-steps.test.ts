/**
 * A person's answer to a question a pickup pass framed is carried out as the
 * chosen option says: an option that holds the item, or leaves its next step
 * to a person, holds it and starts no pass; an option that asks for another
 * pass releases the item and hands the next launch of it the option, once;
 * and an item with its own untaken answer launches apart from any batch, so
 * its own launch takes that answer.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionDigest } from "../../shared/decisions/digest.ts";
import type { OptionNext } from "../../shared/decisions/decision-values.ts";
import type { ParkedDecision } from "../../shared/decisions/park.ts";
import { failed, ok } from "../../shared/outcome.ts";
import type { CommentLike } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import type { LaunchRecord } from "../lib/launches.ts";
import { stationContextOf } from "../lib/line-station.ts";
import {
  personPickupBlock,
  personPickupHolds,
} from "../lib/person-pickup-holds.ts";
import { batchPickups } from "../lib/queue-batch.ts";
import { closeStateDb } from "../lib/state.ts";
import { keptApartKeys, takeCarried } from "../lib/station-answer-store.ts";
import {
  settleStationAnswers,
  type StationPorts,
} from "../lib/station-answers.ts";
import type { Action, RepoReport, WantedItem } from "../lib/types.ts";
import { report as reportOf } from "./line-fixtures.ts";

const SLUG = "example-org/web";
const LINEAR = stationContextOf(SLUG, {
  tracker: { adapter: "linear" },
  links: { itemsOf: () => null, prsOf: () => [] },
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "station-answers-session-"));
  dirs.push(dir);
  return dir;
}

/** A pickup pass's question whose recommended option names `next`, beside one that starts another pass. */
function question(next: OptionNext | undefined): ParkedDecision {
  return {
    schema: "parked-decision/v1",
    class: "scope",
    call: {
      id: "a",
      question: "How should this item go on?",
      options: [
        {
          id: "chosen",
          name: "Hold for manual triage",
          summary: "The item waits for a person.",
          pay: ["It waits."],
          ...(next === undefined ? {} : { next }),
        },
        {
          id: "other",
          name: "Split it and go on",
          summary: "Another pass splits it.",
          pay: ["A pass."],
          next: "pass",
        },
      ],
      recommended: "chosen",
      why: "The item needs a person's look first.",
    },
    steps: [],
    alreadyDone: "The pickup read the item.",
  };
}

/** The need a pickup pass's question raises on `item`, from launch record `pickup-1`. */
function need(item: string, decision: ParkedDecision): Action {
  return {
    stage: "notify",
    target: item,
    record: "tracker",
    reason: "pickup asked",
    cause: "pickup-question",
    evidence: { record: "pickup-1", question: decision.call.question },
    framed: {
      decision,
      digest: decisionDigest(decision),
      at: "2026-11-12T10:00:00.000Z",
    },
  };
}

/** The ports of one tick, recording each release the step asks for. */
function portsAnswering(
  item: string,
  digest: string,
): { ports: StationPorts; releases: string[] } {
  const answer: CommentLike = {
    author: "Dana Lee",
    association: "MEMBER",
    authorRepositoryWriter: true,
    at: "2026-11-12T11:00:00Z",
    editedAt: null,
    url: `https://linear.app/acme/issue/${item}/x#comment-1`,
    body: `answer pickup: approve [${digest}]`,
  };
  const releases: string[] = [];
  const never = async () => failed("refused" as const, "not this step");
  const ports: StationPorts = {
    self: "drive-bot",
    issueRepository: SLUG,
    comments: async () => failed("unreadable", "the forge was read"),
    trackerComments: async () =>
      ok({ comments: [answer], own: { name: "Jig Factory", comments: [] } }),
    rerunFollowup: never,
    doneFollowup: never,
    releasePickup: async (target, record) => {
      releases.push(`${target} ${record ?? ""}`);
      return ok(
        `${target} was not claimed; released its ended launch record, so a later tick picks it up afresh`,
      );
    },
    detachCheckout: never,
    rearmDrive: never,
    clearRecord: never,
  };
  return { ports, releases };
}

/** One tick's answer reading for `item`'s question; the report it leaves. */
async function answered(
  item: string,
  decision: ParkedDecision,
  dir: string,
): Promise<{ report: RepoReport; action: Action; releases: string[] }> {
  const action = need(item, decision);
  const report = reportOf({ actions: [action] });
  const { ports, releases } = portsAnswering(item, decisionDigest(decision));
  await settleStationAnswers(SLUG, report, LINEAR, ports, dir);
  return { report, action, releases };
}

/** A pickup launch of `item`, as the launcher checks it before it starts. */
function pickupOf(item: string): LaunchRecord {
  return {
    id: "next",
    action: "pickup",
    repo: SLUG,
    item,
  } as unknown as LaunchRecord;
}

describe("an option that holds the item", () => {
  it("holds it, reads held and starts no pickup", async () => {
    const dir = scratch();
    const { report, action, releases } = await answered(
      "ENG-12",
      question("hold"),
      dir,
    );
    expect(action.answered?.acted).toMatchObject({
      option: "Hold for manual triage",
      outcome: "held",
    });
    expect(action.answered?.acted?.detail).toStartWith(
      "held ENG-12; no pickup starts until a person releases the hold",
    );
    const holds = personPickupHolds(SLUG, dir);
    expect(holds).toMatchObject({
      ok: true,
      value: [{ item: "ENG-12", by: "Dana Lee" }],
    });
    expect(holds.ok && holds.value[0]?.condition).toBeUndefined();
    // The next tick's pickup of the item is refused, and no answer is handed to one.
    expect(personPickupBlock(pickupOf("ENG-12"), dir)).toStartWith(
      "ENG-12 is held by Dana Lee",
    );
    expect(takeCarried(SLUG, "ENG-12", "next", dir)).toBeNull();
    // Its ended pickup is released, so the pickup after the hold is a fresh one.
    expect(releases).toEqual(["ENG-12 pickup-1"]);
    expect(report.actions).toEqual([]);
    expect(report.quiet).toContainEqual(
      expect.objectContaining({ target: "ENG-12", class: "answered-hold" }),
    );
  });
});

describe("an option whose next step is a person's", () => {
  it("holds the item for a person and starts no pickup", async () => {
    const dir = scratch();
    const { action } = await answered("ENG-14", question("person"), dir);
    expect(action.answered?.acted).toMatchObject({ outcome: "held" });
    expect(action.answered?.acted?.detail).toStartWith(
      "held ENG-14 for a person to take the next step; no pickup starts until a person releases the hold",
    );
    expect(personPickupBlock(pickupOf("ENG-14"), dir)).toStartWith(
      "ENG-14 is held by Dana Lee",
    );
    expect(takeCarried(SLUG, "ENG-14", "next", dir)).toBeNull();
  });
});

describe("an option that asks for another pass", () => {
  for (const next of ["pass", undefined] as const)
    it(`releases the item and hands its next launch the option once (next: ${next ?? "absent"})`, async () => {
      const dir = scratch();
      const { action, releases } = await answered(
        "ENG-16",
        question(next),
        dir,
      );
      expect(action.answered?.acted).toMatchObject({ outcome: "done" });
      expect(releases).toEqual(["ENG-16 pickup-1"]);
      expect(personPickupHolds(SLUG, dir)).toEqual({ ok: true, value: [] });
      expect(personPickupBlock(pickupOf("ENG-16"), dir)).toBeNull();
      expect(takeCarried(SLUG, "ENG-16", "next", dir)).toMatchObject({
        option: "Hold for manual triage",
        by: "Dana Lee",
      });
      expect(takeCarried(SLUG, "ENG-16", "after", dir)).toBeNull();
    });
});

/** A checkout whose label taxonomy has the size group the batch planner reads. */
function checkout(): string {
  const dir = scratch();
  writeFileSync(
    join(dir, "label-taxonomy.yaml"),
    `version: 1
types:
  - id: task
statuses:
  - id: todo
groups:
  - id: size
    required: true
    labels:
      - id: small
`,
  );
  return dir;
}

/** Small served items of one area, each a pickup the tick would launch. */
function batchable(keys: string[]): { items: WantedItem[]; actions: Action[] } {
  const items = keys.map(
    (key): WantedItem => ({
      key,
      title: "task",
      url: null,
      state: "Todo",
      assignee: "alex",
      assignedBy: "writer",
      servedPerson: "alex",
      queueIssue: {
        identifier: key,
        title: "task",
        url: null,
        priority: 2,
        type: "task",
        size: "small",
        createdAt: "2026-01-01",
        state: { id: "s", name: "Todo", type: "unstarted" },
        assignee: { id: "a", name: "alex" },
        labels: ["area:tools"],
        isEpic: false,
        hasOpenChildren: false,
        truncated: [],
      },
    }),
  );
  const actions = keys.map(
    (key): Action => ({
      stage: "pickup",
      target: key,
      record: "tracker",
      reason: "ready",
      evidence: { servedPerson: "alex" },
    }),
  );
  return { items, actions };
}

describe("an item with its own untaken answer", () => {
  const values = {
    do_item: { agents: { codearea_areas: { "area:tools": "tools" } } },
  };

  it("is left out of another item's batch, and its own launch takes the answer", async () => {
    const dir = scratch();
    const root = checkout();
    await answered("ENG-20", question("pass"), dir);
    const plan = () => batchable(["ENG-21", "ENG-20"]);
    // Without the answer the two would be one batch, led by ENG-21.
    const { items, actions } = plan();
    expect(batchPickups(actions, items, values, root)).toHaveLength(1);
    const apart = plan();
    const launched = batchPickups(
      apart.actions,
      apart.items,
      values,
      root,
      keptApartKeys(SLUG, dir),
    );
    expect(launched.map((a) => a.target)).toEqual(["ENG-21", "ENG-20"]);
    expect(launched.every((a) => a.evidence.batchItems === undefined)).toBe(
      true,
    );
    expect(takeCarried(SLUG, "ENG-20", "own", dir)).toMatchObject({
      option: "Hold for manual triage",
    });
    // Once its launch took the answer, it may join a batch again.
    expect(keptApartKeys(SLUG, dir).has("ENG-20")).toBe(false);
  });

  it("has no carry to keep apart when its answer held it: the hold keeps it off the line", async () => {
    const dir = scratch();
    await answered("ENG-22", question("hold"), dir);
    expect(keptApartKeys(SLUG, dir).has("ENG-22")).toBe(false);
    expect(personPickupBlock(pickupOf("ENG-22"), dir)).not.toBeNull();
  });
});
