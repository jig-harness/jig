/**
 * The steps a person's answer to a pickup pass's own question takes when it
 * holds the item: an option's own `next` outranks its name, a note is
 * refused, and a release that fails or is carried is not reported as done.
 */
import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../shared/outcome.ts";
import type { PendingAnswer } from "../../skills/drive-pr/scripts/lib/state/pass-handoff.ts";
import type { LineDecision } from "../lib/dashboard-contract.ts";
import {
  holdPickupForPerson,
  pickupWaitPr,
} from "../lib/pickup-answer-holds.ts";
import { personPickupHolds } from "../lib/person-pickup-holds.ts";
import { closeStateDb } from "../lib/state.ts";
import type { StationPorts } from "../lib/station-answers.ts";
import type { Action } from "../lib/types.ts";

const SLUG = "example-org/web";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const decisionWith = (next: string | undefined): LineDecision =>
  ({
    answer: { station: "pickup", framedBy: "session" },
    decision: {
      call: {
        options: [{ name: "Wait for #23 to merge", ...(next ? { next } : {}) }],
      },
    },
  }) as unknown as LineDecision;

const answerOf = (note?: string): PendingAnswer =>
  ({
    author: "dana",
    choice: { option: "Wait for #23 to merge", ...(note ? { note } : {}) },
  }) as unknown as PendingAnswer;

const action: Action = {
  stage: "notify",
  target: "ENG-12",
  record: "tracker",
  reason: "stalled pickup",
  cause: "pickup-question",
  evidence: { record: "pickup-1" },
};

it("lets an explicit next outrank the name rule", () => {
  expect(pickupWaitPr(decisionWith(undefined), answerOf())).toBe("#23");
  expect(pickupWaitPr(decisionWith("pass"), answerOf())).toBeUndefined();
  expect(pickupWaitPr(decisionWith("person"), answerOf())).toBeUndefined();
});

const portsWith = (release: StationPorts["releasePickup"]): StationPorts =>
  ({ releasePickup: release }) as unknown as StationPorts;

it("refuses a note without placing the hold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-holds-"));
  dirs.push(dir);
  const row = { repo: SLUG } as never;
  const outcome = await holdPickupForPerson(
    row,
    action,
    answerOf("only after review"),
    "hold",
    { ports: portsWith(async () => ok("released")), root: dir },
  );
  expect(outcome.ok).toBe(false);
  expect(personPickupHolds(SLUG, dir)).toMatchObject({ ok: true, value: [] });
});

it("refuses the answer, keeping the hold, when the release fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-holds-"));
  dirs.push(dir);
  const row = { repo: SLUG } as never;
  const outcome = await holdPickupForPerson(row, action, answerOf(), "hold", {
    ports: portsWith(async () => failed("refused", "tracker unreadable")),
    root: dir,
  });
  expect(outcome).toMatchObject({ ok: false });
  expect(personPickupHolds(SLUG, dir)).toMatchObject({
    ok: true,
    value: [{ item: "ENG-12" }],
  });
});

it("holds each released member of a carried batch as the anchor is held", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-holds-"));
  dirs.push(dir);
  const row = { repo: SLUG } as never;
  const ports = {
    releasePickup: async () => failed("carried", "batch anchor"),
    continueBatch: async () =>
      ok({
        detail: "released ENG-13, ENG-14",
        scope: ["ENG-13", "ENG-14"],
        anchor: "ENG-12",
        carriedBy: "dana",
      }),
  } as unknown as StationPorts;
  const outcome = await holdPickupForPerson(row, action, answerOf(), "hold", {
    ports,
    root: dir,
  });
  expect(outcome.ok).toBe(true);
  const held = personPickupHolds(SLUG, dir);
  expect(held.ok && held.value.map((h) => h.item).sort()).toEqual([
    "ENG-12",
    "ENG-13",
    "ENG-14",
  ]);
});

it("holds the siblings a released whole-batch anchor frees, not the ones its pass claimed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-holds-"));
  dirs.push(dir);
  const row = { repo: SLUG } as never;
  const read = (() => ({
    record: {
      item: "ENG-12",
      batchItems: [{ key: "ENG-12" }, { key: "ENG-13" }, { key: "ENG-14" }],
      claimedItems: ["ENG-14"],
    },
    state: {
      kind: "ended",
      exit: {
        at: "2026-11-12T17:22:00Z",
        code: 0,
        signal: null,
        said: "Question: Should the batch follow the shared approach?\n",
      },
      process: null,
    },
    result: "failed",
  })) as unknown as typeof import("../lib/launches.ts").readEnded;
  const outcome = await holdPickupForPerson(row, action, answerOf(), "hold", {
    ports: portsWith(async () => ok("released")),
    root: dir,
    read,
  });
  expect(outcome.ok).toBe(true);
  const held = personPickupHolds(SLUG, dir);
  expect(held.ok && held.value.map((h) => h.item).sort()).toEqual([
    "ENG-12",
    "ENG-13",
  ]);
});
