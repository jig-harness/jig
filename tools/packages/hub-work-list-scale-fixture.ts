import type { TestHub } from "./hub-enrollment-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

/** Adds to the fixture's three open items, across both repositories. */
export function seedWorkList(hub: TestHub) {
  storeWork(hub, (db) => {
    db.transaction(() => {
      db.run(`WITH RECURSIVE issues(n) AS (
        VALUES(100) UNION ALL SELECT n+1 FROM issues WHERE n<5096
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,presence,priority)
      SELECT 'tracker:github.com',json_array('1001',CAST(n AS TEXT)),
        'issue','open',CASE WHEN n>=4850 THEN '1002' ELSE '1001' END,
        CAST(n AS TEXT),'{}',n,'Issue '||n,'backlogged','{}',n%4
      FROM issues`);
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
        FROM source_item WHERE evidence_rev BETWEEN 100 AND 599`,
        ["d".repeat(32)],
      );
      db.run(`INSERT INTO effect
        SELECT 'work','publication-'||evidence_rev,
          'issue:github.com:1001:'||issue_key,1,printf('%032d',evidence_rev),'forge.write',
          '{"action":"pr-open","repo":"sample/widgets"}','digest',1,
          'confirmed-applied','{"appliedProof":{"forgeRecordId":"7"}}',1
        FROM source_item WHERE evidence_rev BETWEEN 100 AND 599`);
    })();
  });
}
