import type { TestHub } from "./hub-enrollment-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

/** Adds to the fixture's three open items, across both repositories. */
export function seedWorkList(hub: TestHub, densePulls = false) {
  storeWork(hub, (db) => {
    // A separate connection seeds these rows. Leave the checkpoint to the hub.
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.transaction(() => {
      db.run(
        `WITH RECURSIVE issues(n) AS (
        VALUES(100) UNION ALL SELECT n+1 FROM issues WHERE n<?
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,presence,priority)
      SELECT 'tracker:github.com',json_array('1001',CAST(n AS TEXT)),
        'issue','open',CASE WHEN n>=4850 THEN '1002' ELSE '1001' END,
        CAST(n AS TEXT),'{}',n,'Issue '||n,'backlogged','{}',n%4
      FROM issues`,
        [densePulls ? 4097 : 5096],
      );
      if (densePulls)
        db.run(
          `WITH RECURSIVE pulls(n) AS (
          VALUES(100) UNION ALL SELECT n+1 FROM pulls WHERE n<1098
        )
        INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
          family_revision,evidence_rev,title,presence,head_sha,base_sha)
        SELECT 'repo:["github.com","1001"]',json_array('pull',n),
          'pull','open','1001',n,'{}',n,'Pull '||n,'{}',?,?
        FROM pulls`,
          ["a".repeat(40), "b".repeat(40)],
        );
      db.run(`INSERT INTO item_edge
        SELECT 'repo:["github.com","1001"]','["pull",7]','closes',p,item,
          '["forge","1001","closing"]','1'
        FROM source_item WHERE evidence_rev BETWEEN 100 AND 199`);
      db.run(`INSERT INTO item_edge VALUES
        ('tracker:github.com','["1001","100"]','blocked-by',
          'tracker:github.com','["1002","3"]','["tracker","1001","links"]','1')`);
      db.run(
        `INSERT INTO attempt
        SELECT 'work','issue:github.com:1001:'||issue_key,1,
          ?, 'boot',1,'lease-'||issue_key,2,NULL,NULL,'aborted',1
        FROM source_item WHERE source_kind='issue' AND evidence_rev BETWEEN 100 AND ?`,
        ["d".repeat(32), densePulls ? 1299 : 599],
      );
      db.run(
        `INSERT INTO effect
        SELECT 'work','publication-'||evidence_rev,
          'issue:github.com:1001:'||issue_key,1,printf('%032d',evidence_rev),'forge.write',
          '{"action":"pr-open","repo":"sample/widgets"}','digest',1,
          'confirmed-applied',json_object('appliedProof',json_object('forgeRecordId',
            CAST(CASE WHEN ? THEN 100 + (evidence_rev - 100)%999 ELSE 7 END AS TEXT))),1
        FROM source_item WHERE source_kind='issue' AND evidence_rev BETWEEN 100 AND ?`,
        [densePulls ? 1 : 0, densePulls ? 1299 : 599],
      );
    })();
  });
}
