import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeStateDb } from "../../../dispatch/lib/state.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import { LINE_STAGED_MS } from "../../core/host-wire.ts";
import { refusedLines } from "../line-parts.ts";
import { type ReportPage, reportHostTick } from "../report.ts";
import { hubCopy, line, lineHello } from "./line-copy.ts";

const roots: string[] = [];
const REPO = "example/allowed";

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "jig-hub-line-refusal-"));
  roots.push(path);
  return path;
}

afterEach(() => {
  for (const path of roots.splice(0)) {
    closeStateDb(path);
    closeDatabase(join(path, "hub-report.sqlite"));
    closeDatabase(join(path, "hub-report-observations.sqlite"));
    closeDatabase(join(path, "hub-drive-polls.sqlite"));
    rmSync(path, { recursive: true, force: true });
  }
});

async function refusedThenPublished(lost: boolean) {
  const path = root();
  const copy = hubCopy(path);
  try {
    let acknowledgement = 0;
    const refused: unknown[] = [];
    const accept = async (page: ReportPage) => {
      const answer = await copy.accept(page);
      acknowledgement = answer.acknowledgement;
      refused.push(...(answer.refused ?? []));
      return answer;
    };
    const known = () => ({
      ...lineHello,
      knownIncarnation: true,
      acknowledgement,
    });
    line(path, "short", "one need", 1);
    expect((await reportHostTick(path, lineHello, accept)).ok).toBe(true);

    const needs = line(path, "large", '🎄\n"'.repeat(4_000), 50);
    // The first tick's window closes after one part of the large line.
    let sent = 0;
    const first = await reportHostTick(path, known(), async (page) =>
      sent++ === 0 ? accept(page) : "deferred",
    );
    expect(first.ok).toBe(true);
    expect(sent).toBe(2);

    // The rest arrives after the first part expired: the hub refuses the
    // generation and keeps serving the earlier line.
    copy.advance(LINE_STAGED_MS + 1);
    // When `lost`, the hub commits the page and its answer never arrives.
    const answered = lost
      ? async (page: ReportPage) => {
          const answer = await accept(page);
          return answer.refused ? null : answer;
        }
      : accept;
    expect((await reportHostTick(path, known(), answered)).ok).toBe(true);
    expect(refused).toEqual([
      {
        repository: REPO,
        generation: expect.any(Number),
        reason: "incomplete-line",
      },
    ]);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "short" },
    });

    // The host dropped the refused generation, on its answer or on the hello
    // that acknowledges what it never answered, so its next tick stages the
    // same line again under a new one, which the hub publishes.
    expect((await reportHostTick(path, known(), accept)).ok).toBe(true);
    expect(refused).toHaveLength(1);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });
  } finally {
    copy.close();
  }
}

test("a host stages a line again after the hub refuses its expired generation", () =>
  refusedThenPublished(false));

test("a host stages a line again when the answer refusing it was lost", () =>
  refusedThenPublished(true));

test("an acknowledgement is not stored without the refusals its answer names", async () => {
  const path = root();
  const copy = hubCopy(path);
  try {
    line(path, "large", '🎄\n"'.repeat(4_000), 50);
    const outbox = () => new Database(join(path, "hub-report.sqlite"));
    const reported = await reportHostTick(path, lineHello, async (page) => {
      const answer = await copy.accept(page);
      const db = outbox();
      db.run(`CREATE TRIGGER interrupted BEFORE DELETE ON report_records
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
      db.close();
      const { repository, generation } = page.records[0] ?? {};
      return {
        ...answer,
        refused: [{ repository: `${repository}`, generation: generation ?? 0 }],
      };
    });
    expect(reported.ok).toBe(false);
    const db = outbox();
    expect(db.query("SELECT acknowledgement FROM report_state").get()).toEqual({
      acknowledgement: 0,
    });
    db.close();
  } finally {
    copy.close();
  }
});

test("a report answer's refused lines are read as the host acts on them, and a malformed list is not read as none", () => {
  expect(refusedLines(undefined)).toEqual([]);
  expect(
    refusedLines([
      { repository: "Example/Allowed", generation: 4, reason: "line-quota" },
    ]),
  ).toEqual([{ repository: "example/allowed", generation: 4 }]);
  for (const malformed of [
    null,
    "line-quota",
    [{ repository: "example/allowed", generation: 0 }],
    [{ repository: "example/allowed", generation: 1.5 }],
    [{ repository: 7, generation: 4 }],
    [{ repository: "example/allowed", generation: 4 }, null],
  ])
    expect(refusedLines(malformed)).toBeNull();
});
