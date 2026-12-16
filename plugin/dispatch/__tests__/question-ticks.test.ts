/**
 * A parked drive's two questions over real ticks, with the fake forge: the
 * answer to one leaves a record while the other is still asked, an answer the
 * tick read is sent and not yet acted on, and the re-arm's receipts, read by a
 * later tick, are written onto the question each is for.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import {
  ledgerComment,
  openPr,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import { dispatchState, machineFile } from "./launch-fixtures.ts";

const HEAD = "feature/7-parked";
const PARKED_AT = "2026-10-30T21:00:00.000Z";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const item = (key: string) => ({
  key,
  kind: "finding" as const,
  reason: `Which budget for ${key}?`,
  round: 2,
  at: PARKED_AT,
});

function storedLine(w: World): LineSnapshot {
  const db = new Database(join(dispatchState(w), "state.sqlite"));
  try {
    const row = db.query("SELECT line FROM tick_line WHERE id = 1").get() as {
      line: string;
    };
    return JSON.parse(row.line) as LineSnapshot;
  } finally {
    db.close();
  }
}

it("records each question's answer as sent, then its own receipt", async () => {
  const w = world();
  current = w;
  w.setConfig("dispatch: {}\n");
  machineFile(w, [], {}, ["notify"]);
  w.setPrs("open", [openPr(7, HEAD)]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  const parked = stoppedLedger(7, 8, { parked: [item("F1"), item("F2")] });
  const ledger = ledgerComment(701, parked);
  const answer = (id: number, key: string, at: string) => ({
    ...ledger,
    id,
    created_at: at,
    updated_at: at,
    html_url: `https://forge.example/pull/7#issuecomment-${id}`,
    body: `answer ${key}: three attempts`,
  });
  const first = answer(702, "F1", "2026-10-30T22:00:00Z");
  const second = answer(703, "F2", "2026-10-30T23:00:00Z");
  const tick = async (...comments: unknown[]) => {
    w.setComments(7, comments as never);
    expectSpawnExit(await w.dispatch(["--repo", w.repo, "--json"]), 0);
    const line = storedLine(w);
    const left = (line.settled ?? [])
      .flatMap((entry) => entry.questions ?? [])
      .map((q) => ({
        id: q.id,
        url: q.sent?.url ?? null,
        outcome: q.receipt?.outcome ?? null,
      }));
    return {
      asked: line.needs.flatMap((n) => n.decisions.map((d) => d.key)),
      left,
    };
  };

  expect(await tick(ledger)).toEqual({ asked: ["F1", "F2"], left: [] });
  expect(await tick(ledger, first)).toEqual({
    asked: ["F2"],
    left: [{ id: expect.any(String), url: first.html_url, outcome: null }],
  });
  const both = await tick(ledger, first, second);
  expect(both.asked).toEqual([]);
  expect(both.left).toHaveLength(2);
  expect(both.left.map((q) => [q.url, q.outcome])).toEqual(
    expect.arrayContaining([
      [first.html_url, null],
      [second.html_url, null],
    ]),
  );
  expect(new Set(both.left.map((q) => q.id)).size).toBe(2);
  const receipt = (key: string, by: typeof first) => ({
    key,
    kind: "finding" as const,
    reason: item(key).reason,
    parkedAt: PARKED_AT,
    outcome: "answered" as const,
    answers: [{ author: by.user.login, at: by.created_at, url: by.html_url }],
    answeredAt: by.created_at,
    resolvedAt: "2026-10-30T23:30:00.000Z",
  });
  const rearmed = stoppedLedger(7, 8, {
    parked: [],
    resolvedParks: [receipt("F1", first), receipt("F2", second)],
  });
  const settled = (await tick(ledgerComment(701, rearmed), first, second)).left;
  expect(settled).toHaveLength(2);
  expect(settled.map((q) => [q.url, q.outcome])).toEqual(
    expect.arrayContaining([
      [first.html_url, "acted"],
      [second.html_url, "acted"],
    ]),
  );
  expect(new Set(settled.map((q) => q.id)).size).toBe(2);
});
