import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateHub } from "../schema.ts";
import { pushSnapshot } from "../viewer-read.ts";

test("push reads its cursor and timestamp-less closed pulls from one snapshot across a yield", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-push-snapshot-"));
  const path = join(dir, "hub.sqlite");
  try {
    using db = new Database(path);
    migrateHub(db);
    db.exec("PRAGMA journal_mode=WAL");
    db.run("INSERT INTO instance_root VALUES (1,'instance',1,'digest',0)");
    db.run("INSERT INTO recovery_position VALUES (1,1,1,2,'first')");
    const addClosed = (number: number) => {
      db.run(
        `INSERT INTO source_item
        (p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,presence)
        VALUES ('repo:["github","7"]',json_array('pull',?),'pull','closed','7',?,'{}',1,'{}')`,
        [number, number],
      );
    };
    addClosed(42);
    const read = pushSnapshot(path, async () => ({
      ok: false,
      code: "recovery-paused",
    }));
    const { signal } = new AbortController();
    await read(
      100,
      async (snapshot, turn) => {
        expect(snapshot.feedPosition(100).serial).toBe(2);
        db.transaction(() => {
          addClosed(43);
          db.run("UPDATE recovery_position SET serial=3,op_id='second'");
        })();
        await turn(true);
        expect(snapshot.feedPosition(100).serial).toBe(2);
        expect(snapshot.openPullIds(["7"])).toEqual(["pull:github:7:42"]);
      },
      signal,
    );
    await read(
      100,
      async (snapshot) => {
        expect(snapshot.feedPosition(100).serial).toBe(3);
        expect(snapshot.openPullIds(["7"])).toEqual([
          "pull:github:7:42",
          "pull:github:7:43",
        ]);
      },
      signal,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
