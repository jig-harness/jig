import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { EVENT_FAMILIES } from "../../design/hub-storage/families.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { pullReadinessOperations } from "../../packages/hub/src/storage/pull-readiness.ts";
import { authoredNumbers } from "../../packages/hub/src/storage/pull-takeover.ts";
import {
  BASE,
  FORGE,
  HEAD,
  openIntakeStorage,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";

function pullPollPlan(sqlite: Database) {
  const db = drizzle(sqlite);
  const plans: string[] = [];
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      plans.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
      return db.all<T>(query);
    },
  };
  return { db, plans, polls: pullReadinessOperations(queries) };
}

test("the pull poll visits only pull keys and seeks each candidate by its full key", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath);
  const { db, plans, polls } = pullPollPlan(sqlite);
  const nowMs = 1;
  db.run(sql`INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
    family_revision,evidence_rev,presence,author) VALUES
    (${REPO_PARTITION},'["pull",7]','pull','open','1',7,'{}',1,'{}','robot')`);
  expect(
    polls.pullsToRead(REPO_PARTITION, "example/project", nowMs, ["robot"]),
  ).toEqual([{ partition: REPO_PARTITION, target: '["pull",7]' }]);
  expect(plans.find((line) => /^(SEARCH|SCAN) i\s/.test(line))).toMatch(
    /^SEARCH i .*\(p=\? AND item=\?\)/,
  );
  expect(
    plans.find((line) => /^(SEARCH|SCAN) source_item\s/.test(line)),
  ).toMatch(/^SEARCH source_item .*\(p=\? AND item>\? AND item<\?\)/);
  plans.length = 0;
  expect(polls.pullsToRead(REPO_PARTITION, "example/project", nowMs)).toEqual(
    [],
  );
  expect(plans).toContain("SCAN CONSTANT ROW");
  expect(plans.some((line) => /^(SEARCH|SCAN) source_item\s/.test(line))).toBe(
    false,
  );
  const emptyAuthors = db
    .all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN ${authoredNumbers(REPO_PARTITION, [])}`,
    )
    .map(({ detail }) => detail);
  expect(emptyAuthors).toEqual(["SCAN CONSTANT ROW"]);
});

test("the pull poll seeks closed readiness history and latest coverage gap by full key without ANALYZE", () => {
  using on = openIntakeStorage();
  using sqlite = new Database(on.config.databasePath);
  const { db, plans, polls } = pullPollPlan(sqlite);
  const nowMs = 10_000_000;
  const hourMs = 3_600_000;
  const insertClosedPull = (
    number: number,
    lastReadMs: number,
    gaps: readonly Record<string, unknown>[],
  ) => {
    const target = JSON.stringify(["pull", number]);
    db.run(sql`INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
      family_revision,evidence_rev,presence,author,closed_ms) VALUES
      (${REPO_PARTITION},${target},'pull','closed','example/project',${number},'{}',1,'{}','alice',${lastReadMs})`);
    db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
      (${REPO_PARTITION},'pull-takeover',${target},1,${target},${lastReadMs - 60_000},'{"version":1,"active":true}')`);
    for (let revision = 1; revision <= 3; revision += 1) {
      const occurred = lastReadMs - (3 - revision) * 60_000;
      db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
        (${REPO_PARTITION},'pull-readiness',${target},${revision},${target},${occurred},
        '{"version":1,"verdict":{"reasons":[],"checks":"passed"}}')`);
    }
    for (const [index, gap] of gaps.entries()) {
      db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES
        (${REPO_PARTITION},'coverage-gap',${target},${index + 1},${target},${lastReadMs + index},
        ${JSON.stringify({ version: 1, ...gap })})`);
    }
  };
  // #7: closed, last read > 1 h ago, latest coverage-gap closed -> due.
  insertClosedPull(7, nowMs - 2 * hourMs, [
    { status: "open", holdUntilAtMs: nowMs + hourMs, watermark: 0 },
    { status: "closed", holdUntilAtMs: null, watermark: 0 },
  ]);
  // #8: closed, last read < 1 h ago -> not due.
  insertClosedPull(8, nowMs - 600_000, []);
  // #9: closed, last read > 1 h ago, latest coverage-gap still open -> held.
  insertClosedPull(9, nowMs - 2 * hourMs, [
    { status: "open", holdUntilAtMs: nowMs + hourMs, watermark: 0 },
  ]);

  expect(
    polls.capturePullsToRead(REPO_PARTITION, "example/project", nowMs),
  ).toEqual([
    { partition: REPO_PARTITION, target: '["pull",7]', watermark: 0 },
  ]);

  const afterOuter = plans.slice(plans.indexOf("SCAN o"));
  expect(afterOuter.find((line) => line.includes("by_binding"))).toMatch(
    /USING COVERING INDEX by_binding \(p=\? AND family=\? AND binding=\?\)/,
  );
  expect(afterOuter.find((line) => /^(SEARCH|SCAN) gap\s/.test(line))).toMatch(
    /^SEARCH gap .*\(p=\? AND family=\? AND entity=\? AND revision=\?\)/,
  );
});

function storageSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...storageSourceFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
      files.push(full);
  }
  return files;
}

function pullReadinessAliases(text: string): string {
  const aliases = new Set(["PULL_READINESS"]);
  for (const match of text.matchAll(
    /\b(?:PULL_READINESS\s+as\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*=\s*["']pull-readiness["'])/g,
  )) {
    const alias = match[1] ?? match[2];
    if (alias) aliases.add(alias);
  }
  return [...aliases].join("|");
}

function filePullReadinessWrites(text: string): number {
  const names = pullReadinessAliases(text);
  const familyRe = new RegExp(
    `family:\\s*(?:["']pull-readiness["']|(?:${names})\\b)`,
  );
  const appends = [
    ...text.matchAll(/appendEvent\s*\([\s\S]{0,400}?\)/g),
  ].filter(([call]) => familyRe.test(call)).length;
  const inserts = [
    ...text.matchAll(
      new RegExp(
        `INSERT\\s+INTO\\s+event_record[\\s\\S]{0,300}?(?:["']pull-readiness["']|\\$\\{(?:${names})\\})`,
        "g",
      ),
    ),
  ].length;
  return appends + inserts;
}

function pullReadinessWriterSites(storageRoot: string): string[] {
  return storageSourceFiles(storageRoot)
    .flatMap((file) => {
      const rel = relative(storageRoot, file);
      if (rel === "source-events.ts") return [];
      const count = filePullReadinessWrites(readFileSync(file, "utf8"));
      return Array.from({ length: count }, () => rel);
    })
    .sort();
}

test("every pull-readiness writer sets entity and binding to the same pull target", async () => {
  expect(EVENT_FAMILIES["pull-readiness"].binding).toBe("The pull");
  const storageRoot = join(import.meta.dir, "../../packages/hub/src/storage");
  expect(pullReadinessWriterSites(storageRoot)).toEqual(["pull-readiness.ts"]);

  using on = openIntakeStorage();
  const target = JSON.stringify(["pull", 7]);
  for (const [index, state] of (["open", "closed"] as const).entries()) {
    const at = 1_000 + index * 60_000;
    const recorded = await on.storage.recordTrustedRead({
      captured: on.storage.captureSourceTarget({
        partition: REPO_PARTITION,
        target,
      }),
      coverage: "complete",
      sourceUpdatedAtMs: at,
      reads: [
        {
          kind: "forge",
          repositoryId: String(REPO_ID),
          observation: {
            sourceInstanceId: FORGE,
            repo: "example/project",
            prNumber: 7,
            observedAtMs: at,
            headSha: HEAD,
            baseSha: BASE,
            state,
            mergeableState: "clean",
            unresolvedThreadCount: 0,
            pullLabels: [],
            approvalEvidence: {
              baseRef: "main",
              coverage: "complete",
              events: [],
              forgeDecision: "none",
            },
          },
        },
      ],
      pullReadiness: {
        headBranch: { name: "topic/7", repositoryId: String(REPO_ID) },
        managedBase: "main",
        mergeable: "MERGEABLE",
        mergeState: "CLEAN",
        policy: {
          revision: null,
          requiredChecks: [],
          reviewerApp: null,
          reviewerPattern: null,
          reviewWitness: null,
          holdLabels: ["jig:hold"],
        },
        checks: [],
        threadsComplete: true,
        points: [],
        reviewedHead: false,
        earlierLine: {},
      },
    });
    expect(recorded).toMatchObject({ ok: true });
  }

  using sqlite = new Database(on.config.databasePath);
  const rows = sqlite
    .query(
      "SELECT entity, binding FROM event_record WHERE p = ? AND family = 'pull-readiness' ORDER BY revision",
    )
    .all(REPO_PARTITION) as { entity: string; binding: string }[];
  expect(rows).toEqual([
    { entity: target, binding: target },
    { entity: target, binding: target },
  ]);
});
