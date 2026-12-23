import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../connection.ts";
import { migrateHub } from "../schema.ts";
import { workItemOperations } from "../work-items.ts";

test("inspecting one pull reads its opening records once", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  db.run(`INSERT INTO source_item
    (p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,presence)
    VALUES ('repo:["github","7"]','["pull",42]','pull','closed','7',42,'{}',1,'{}')`);
  const queries = drizzle(db);
  const dialect = new SQLiteSyncDialect();
  let openingReads = 0;
  const counted: Queries = {
    all<T>(input: Parameters<Queries["all"]>[0]) {
      const text =
        typeof input === "string"
          ? input
          : dialect.sqlToQuery(input.getSQL()).sql;
      if (
        text.startsWith("SELECT e.work_id,e.attempt_no,") &&
        text.includes("e.target_body")
      )
        openingReads++;
      return queries.all<T>(input);
    },
    run: queries.run.bind(queries),
  };
  const item = workItemOperations(counted, () => 1).workItem(
    "pull:github:7:42",
    ["7"],
  );
  expect(item?.item.state).toBe("closed");
  expect(item?.item.closedAtMs).toBeNull();
  expect(openingReads).toBe(1);
});
