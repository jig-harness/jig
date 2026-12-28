// Scope: history-independent read cost for `health.totals`. Uses statement and
// row counts (no wall clock) to fail whenever warm reads grow with older
// history again or any unbroken event-loop piece exceeds bounded work.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  CYCLE_MEDIAN_HEADER,
  HEALTH_TOTALS_PATH,
} from "../../packages/protocol/src/health-totals.ts";
import {
  DAY_MS,
  dayOf,
  monthOf,
} from "../../packages/hub/src/storage/measurement/periods.ts";
import {
  encodeStats,
  ofValue,
} from "../../packages/hub/src/storage/measurement/stats.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { ALICE, asAlice, ask, frame } from "./hub-viewer-requests.ts";

const isPostgres = process.env.JIG_HUB_STORAGE_TEST_ENGINE === "postgres";

const ALPHA = { repositoryId: "11001", repoId: "sample/alpha" };
const BETA = { repositoryId: "11002", repoId: "sample/beta" };
const TRACKER = "tracker:github.com";
const HOUR = 3_600_000;
const ROWS_PER_PIECE = 400;

/** Count statements, rows, largest single-statement read, and the statements and
 * rows of the largest unbroken loop piece (no wall clock). */
function countStatements() {
  const none = {
    statements: 0,
    rows: 0,
    largestRead: 0,
    largestPiece: 0,
    largestPieceRows: 0,
  };
  const count = { ...none };
  let [piece, pieceRows] = [0, 0];
  const wrapped = new WeakSet<object>();
  type Statement = ReturnType<Database["prepare"]>;
  const counted = (statement: Statement) => {
    if (wrapped.has(statement)) return statement;
    wrapped.add(statement);
    for (const name of ["all", "values", "get", "run"] as const) {
      const fn = statement[name];
      statement[name] = ((...values: never[]) => {
        count.statements += 1;
        piece += 1;
        count.largestPiece = Math.max(count.largestPiece, piece);
        const found: unknown = fn.apply(statement, values);
        if (name !== "run") {
          const n = Array.isArray(found) ? found.length : found ? 1 : 0;
          count.rows += n;
          count.largestRead = Math.max(count.largestRead, n);
          pieceRows += n;
          count.largestPieceRows = Math.max(count.largestPieceRows, pieceRows);
        }
        return found;
      }) as never;
    }
    return statement;
  };
  const { prepare, query } = Database.prototype;
  const spies = [
    spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof prepare>
    ) {
      return counted(prepare.apply(this, args));
    } as typeof prepare),
    spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof query>
    ) {
      return counted(query.apply(this, args) as Statement);
    } as typeof query),
  ];
  let next = setImmediate(function turn() {
    [piece, pieceRows] = [0, 0];
    next = setImmediate(turn);
  });
  return {
    async during<T>(read: () => Promise<T>) {
      Object.assign(count, none);
      [piece, pieceRows] = [0, 0];
      const answer = await read();
      return { answer, ...count };
    },
    [Symbol.dispose]: () => {
      clearImmediate(next);
      for (const spy of spies) spy.mockRestore();
    },
  };
}

function seedHistory(dbPath: string, today: number, oldDays: number) {
  const repos = [ALPHA, BETA].map((r) => ({
    ...r,
    part: repoPartition("github.com", r.repositoryId),
  }));
  const hostId = "a".repeat(32);
  using db = new Database(dbPath, { readwrite: true });
  db.exec("BEGIN");
  const ins = (t: string, cols: string) =>
    db.prepare(
      `INSERT OR IGNORE INTO ${t}(${cols}) VALUES (${cols
        .split(",")
        .map(() => "?")
        .join(",")})`,
    );
  const sItem = ins(
    "source_item",
    "p,item,source_kind,source_state,repo,issue_key,pr_number,family_revision,evidence_rev,title,workflow,closed_ms,presence",
  );
  const sOrder = ins(
    "work_order",
    "p,work_id,target,evidence_rev,evaluation,next_due,remaining,eligibility",
  );
  const sOffer = ins(
    "offer",
    "p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload",
  );
  const sAtt = ins(
    "attempt",
    "p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms",
  );
  const sRec = ins(
    "attempt_recovery",
    "p,work_id,attempt_no,offer_id,grant_rev",
  );
  const sEff = ins(
    "effect",
    "p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms",
  );
  const sObs = ins(
    "observation",
    "p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,generation,host_id,run_id,boundary,details",
  );
  const sTrim = ins(
    "trimmed_evidence",
    "p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage",
  );
  const sSum = ins(
    "period_summary",
    "p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats,withdrawn_ms",
  );
  const sProg = db.prepare(
    "INSERT OR REPLACE INTO measurement_progress(p,day_ms,month_ms) VALUES (?,?,?)",
  );
  const hex = (n: number) => n.toString(16).padStart(32, "0");
  const addPr = (idx: number, dayOffset: number, trimmed: boolean) => {
    const r = repos[idx % repos.length];
    if (!r) return;
    const pr = 5000 + idx;
    const merged = today - dayOffset * DAY_MS + HOUR + (idx % 10) * 60_000;
    const start = merged - 2 * HOUR;
    const wid = `issue:github.com:${r.repositoryId}:${pr}`;
    const item = JSON.stringify([r.repositoryId, String(pr)]);
    const pull = JSON.stringify(["pull", pr]);
    sItem.run(
      TRACKER,
      item,
      "issue",
      "closed",
      r.repositoryId,
      String(pr),
      null,
      "{}",
      1,
      `I${pr}`,
      "done",
      merged,
      "{}",
    );
    sItem.run(
      r.part,
      pull,
      "pull",
      "merged",
      r.repositoryId,
      null,
      pr,
      "{}",
      1,
      `P${pr}`,
      null,
      merged,
      "{}",
    );
    sOrder.run(
      "work",
      wid,
      JSON.stringify([TRACKER, item]),
      1,
      1,
      null,
      0,
      "{}",
    );
    const offerBody = JSON.stringify({
      automatic: true,
      inputs: [{ partition: TRACKER, target: item }],
      targets: [
        {
          kind: "branch",
          id: JSON.stringify(["github.com", r.repositoryId, `w/${pr}`]),
        },
      ],
    });
    sOffer.run(
      "work",
      `of-${pr}`,
      hostId,
      "b1",
      wid,
      1,
      1,
      "claimed",
      merged,
      offerBody,
    );
    sAtt.run(
      "work",
      wid,
      1,
      hostId,
      "b1",
      1,
      `l-${pr}`,
      merged,
      "completed",
      start,
    );
    sRec.run("work", wid, 1, `of-${pr}`, 1);
    const putEff = (
      res: string,
      inv: string,
      k: string,
      body: string,
      st: string,
      ev: string,
      cm: number,
    ) => sEff.run("work", res, wid, 1, inv, k, body, "d", merged, st, ev, cm);
    putEff(
      `rl-${pr}`,
      hex(0x10000 + idx),
      "launch",
      '{"workflow":"pickup","model":"m"}',
      "settled",
      JSON.stringify({ startedAtMs: start }),
      start,
    );
    putEff(
      `rp-${pr}`,
      hex(0x20000 + idx),
      "git.push",
      JSON.stringify({ repo: r.repoId, branch: `w/${pr}` }),
      "confirmed-applied",
      "{}",
      start + 1000,
    );
    putEff(
      `ro-${pr}`,
      hex(0x30000 + idx),
      "forge.write",
      JSON.stringify({
        action: "pr-open",
        repo: r.repoId,
        headBranch: `w/${pr}`,
        baseBranch: "main",
      }),
      "confirmed-applied",
      JSON.stringify({ appliedProof: { forgeRecordId: String(pr) } }),
      start + 2000,
    );
    if (trimmed)
      sTrim.run(
        r.part,
        "forge-landed",
        `m-${pr}`,
        1,
        "merge",
        JSON.stringify([r.repositoryId]),
        `sha256:${idx.toString(16).padStart(64, "0")}`,
        merged,
        0,
        "{}",
      );
    else
      sObs.run(
        r.part,
        "forge-landed",
        `m-${pr}`,
        1,
        pull,
        merged,
        merged,
        "complete",
        null,
        null,
        null,
        null,
        null,
        null,
        "{}",
      );
  };
  let seq = 0;
  for (let i = 0; i < 20; i += 1) addPr(seq++, i % 14, false);
  const hostSrc = JSON.stringify(["host", hostId]);
  const runDetails = JSON.stringify({
    resultKind: "terminal",
    outcome: "completed",
    execution: { durationMs: 60_000 },
  });
  for (let i = 0; i < 12; i += 1) {
    const r = repos[i % repos.length];
    if (!r) continue;
    const wid = `issue:github.com:${r.repositoryId}:${5000 + i}`;
    const at = today + HOUR + i * 1000;
    sObs.run(
      "work",
      hostSrc,
      JSON.stringify(["result", wid, 1, `t-${i}`]),
      1,
      wid,
      at,
      at,
      "complete",
      wid,
      1,
      1,
      hostId,
      `run-${i}`,
      JSON.stringify([r.repositoryId]),
      runDetails,
    );
    sObs.run(
      r.part,
      "ci",
      `trusted:c-${i}`,
      1,
      '["commit","c"]',
      null,
      at,
      "complete",
      null,
      null,
      null,
      null,
      null,
      null,
      '{"observation":{"status":"passed"},"version":1}',
    );
  }
  const stats = encodeStats({
    ...ofValue(3),
    total: 3,
    count: 3,
    denominator: 3,
    missing: 0,
  });
  const putSum = (dayOffset: number) => {
    const startMs = today - dayOffset * DAY_MS;
    for (const r of repos) {
      const b = JSON.stringify([r.repositoryId]);
      sSum.run(
        r.part,
        b,
        "day",
        startMs,
        "merges",
        "merge/1",
        "{}",
        1,
        stats,
        null,
      );
      sSum.run(
        r.part,
        b,
        "day",
        startMs,
        "cycle-time-ms",
        "merge/1",
        "{}",
        1,
        stats,
        null,
      );
      sSum.run(
        "work",
        b,
        "day",
        startMs,
        "attempt-duration-ms",
        "run/1",
        "{}",
        1,
        stats,
        null,
      );
    }
  };
  for (let d = 30; d < 30 + oldDays; d += 1) {
    for (let k = 0; k < 3; k += 1) addPr(seq++, d, true);
    putSum(d);
  }
  for (let d = 1; d < 14; d += 1) putSum(d);
  for (const p of ["work", ...repos.map((r) => r.part)])
    sProg.run(p, today, monthOf(today));
  db.exec("COMMIT");
}

test.skipIf(isPostgres)(
  "health.totals read counts stay bounded per piece and do not grow with 10x old history",
  async () => {
    const measure = async (oldDays: number) => {
      using scratch = enrollmentScratch();
      const today = dayOf(scratch.clock.now());
      using counted = countStatements();
      await using hub = await openHub(scratch, `health-cost-${oldDays}`, {
        repositories: [ALPHA, BETA],
      });
      await hub.hub.addPartition(TRACKER);
      await hub.hub.addPartition(
        repoPartition("github.com", ALPHA.repositoryId),
      );
      await hub.hub.addPartition(
        repoPartition("github.com", BETA.repositoryId),
      );
      await hub.admin.allowViewer({
        viewer: ALICE,
        capabilities: ["work.read", "health.read"],
        repositories: [ALPHA.repoId, BETA.repoId],
        fleetScope: "all",
        lifetimeMs: 90 * DAY_MS,
        actor: "operator",
      });
      seedHistory(hub.config.databasePath, today, oldDays);
      const call = () =>
        counted.during(async () => {
          const res = await ask(
            hub,
            "feed",
            HEALTH_TOTALS_PATH,
            { ...asAlice, [CYCLE_MEDIAN_HEADER]: "1" },
            frame("health.totals", { days: 14 }),
          );
          expect(res.status).toBe(200);
          return res;
        });
      const cold = await call();
      const warm = await call();
      using ro = new Database(hub.config.databasePath, { readonly: true });
      const plan = ro
        .query<{ detail: string }, []>(
          `EXPLAIN QUERY PLAN SELECT min(counted_ms) FROM trimmed_evidence WHERE p='${repoPartition("github.com", ALPHA.repositoryId)}' AND kind='merge'`,
        )
        .all()
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toContain("trimmed_day");
      return { cold, warm };
    };

    const small = await measure(20);
    const large = await measure(200);

    // Warm reads do not grow with 10x old history (60 -> 600 old PRs, 180 -> 1,800 effects).
    expect(large.warm.rows).toBeLessThanOrEqual(small.warm.rows + 10);
    expect(large.warm.statements).toBeLessThanOrEqual(
      small.warm.statements + 5,
    );
    expect(large.warm.rows).toBeLessThan(large.cold.rows);
    expect(large.cold.largestRead).toBeLessThanOrEqual(600);
    expect(large.cold.largestPiece).toBeLessThanOrEqual(120);
    // Below the 620 openings that a cold scan without pauses reads at once.
    expect(large.cold.largestPieceRows).toBeLessThanOrEqual(ROWS_PER_PIECE);
    expect(large.warm.largestRead).toBeLessThanOrEqual(600);
    expect(large.warm.largestPiece).toBeLessThanOrEqual(120);
    expect(large.warm.largestPieceRows).toBeLessThanOrEqual(ROWS_PER_PIECE);
  },
  30_000,
);
