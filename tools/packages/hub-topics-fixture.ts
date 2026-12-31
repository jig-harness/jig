// Shared fixtures, refusal cases, filled v13 seeds, and cross-engine snapshot
// helpers for the schema-14 (topics, decisions, tasks and shelf) tests.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import type { SQL } from "bun";
import { type SQL as DrizzleSQL, sql } from "drizzle-orm/sql";
import { migrations } from "../../packages/hub/src/storage/schema.ts";
import type { topicReadOperations } from "../../packages/hub/src/storage/topics-reads.ts";
import { HUB_APPLICATION_ID } from "../../packages/hub/src/storage/version.ts";

export const TOPIC_SEED = `
  INSERT INTO topic VALUES ('work','t1','active','off',1,1,41,1,1,'td1',100,NULL);
  INSERT INTO topic VALUES ('work','t2','active','off',1,1,1,0,1,'td2',100,NULL);
  INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t1','owner');
  INSERT INTO topic_lead VALUES ('work','t1',1,'person:11111111111111111111111111111111','session:11111111111111111111111111111111','kd1',0,100,NULL,NULL);
  INSERT INTO ask VALUES ('work','a1','t1','decision',41,1,'cd1','open','ordinary',NULL,'b1','phone','person:11111111111111111111111111111111',0,1,0,100,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','a2','t1','decision',42,1,'cd2','open','ordinary',NULL,'b1','phone','person:11111111111111111111111111111111',0,1,0,101,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-other','t2','decision',1,1,'cd3','open','ordinary',NULL,'b2','phone','person:11111111111111111111111111111111',0,1,0,102,NULL,NULL,NULL);
  INSERT INTO ask_revision VALUES ('work','a1',1,'cd1','obj1',100);
  INSERT INTO shelf_item VALUES ('work','sh1','person:11111111111111111111111111111111','nd1',NULL,1);
  INSERT INTO shelf_version VALUES ('work','sh1',1,'page','m1',NULL,64,'tx1',NULL,NULL,0,100,NULL,NULL,NULL,NULL);
`;

/** Valid companion inserts proving the constraints are not over-broad. */
export const VALID_TWINS = `
  UPDATE topic_lead SET ended_ms=105, ended_why='released' WHERE p='work' AND topic_id='t1' AND term=1;
  INSERT INTO topic_lead VALUES ('work','t1',2,'person:11111111111111111111111111111111','session:22222222222222222222222222222222','kd2',0,106,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-t2-41','t2','decision',41,1,'cdx','open','ordinary',NULL,'b2','phone','person:11111111111111111111111111111111',0,1,0,106,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','t-t1-41','t1','task',41,1,'cdx','open','ordinary',NULL,'b1','computer','person:11111111111111111111111111111111',0,1,0,106,NULL,NULL,NULL);
  INSERT INTO ask_link VALUES ('work','t1','a1','affects','a2','opt1',1);
  INSERT INTO ask_answer VALUES ('work','a1',1,1,'cd1','opt1','person:11111111111111111111111111111111',NULL,'browser',NULL,110,NULL,NULL);
  INSERT INTO ask_answer VALUES ('work','a1',2,1,'cd1','opt2','person:11111111111111111111111111111111','session:22222222222222222222222222222222','reported',NULL,111,NULL,NULL);
`;

export const FILLED_V13_SEED = `
  INSERT INTO instance_root VALUES (1,'inst-v13',1,'manifest-v13',0);
  INSERT INTO partition_head VALUES ('directory','directory',2,'op2','d2'),('work','work',3,'op3','d3'),('repo:r1','repo',1,'op4','d4');
  INSERT INTO access_revision VALUES ('directory','host-1',1,'boot-1','sd1','{"repos":["r1"]}',1000,1);
  INSERT INTO credential VALUES ('directory','cred-1','host-1','secret-hash','host',NULL,NULL,'{}',2000,NULL);
  INSERT INTO host_profile VALUES ('directory','host-1','personal','u-alice',4,1,1,'{}');
  INSERT INTO owner_lease VALUES ('work','repo:r1',1,'lease-1','host-1','boot-1',1,2000,NULL);
  INSERT INTO work_order VALUES ('work','w1','repo:r1#1',1,1,NULL,1000,'{}');
  INSERT INTO offer VALUES ('work','off1','host-1','boot-1','w1',1,1,'pending',2000,'{}');
  INSERT INTO attempt VALUES ('work','w1',1,'host-1','boot-1',1,'lease-a1',2000,NULL,NULL,NULL,1000);
  INSERT INTO effect VALUES ('work','res-1','w1',1,'${"a".repeat(32)}','launch','{}','dig1',2000,'running','{}',1005);
  INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('directory','access','host-1',1,'host-1',1000,'{"ok":true}');
  INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    VALUES ('repo:r1','forge','pull-1',1,'pull-1',1000,'complete','{"trust":"trusted","observation":{"headSha":"${"b".repeat(40)}","state":"open"}}');
  INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,title,workflow,assignee,author,draft,presence)
    VALUES ('repo:r1','pull-1','pull','open','r1',1,'{}',1,'Sample PR','open','alice','alice',0,'present');
  INSERT INTO item_edge VALUES ('repo:r1','pull-1','references','repo:r1','issue-1','forge','1');
  INSERT INTO item_facet VALUES ('repo:r1','pull-1','label','bug');
  INSERT INTO replay VALUES ('host-1','OP-HOST-04','k1','work','pd1','op-r1','{"ok":true}',NULL,'msg-1',1000);
  INSERT INTO merge_wish VALUES ('work','pull-1','req-1','{"pull":"pull-1"}');
  INSERT INTO rollout_state(p,singleton,generation,state,hub_digest,max_unavailable,revocation_floor)
    VALUES ('directory',1,0,'idle','${"c".repeat(64)}',1,0);
  INSERT INTO trimmed_evidence(p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage)
    VALUES ('work','host','e1',1,'run','[]','td1',1000,0,'{"run":"r1"}');
  INSERT INTO charge(p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,merge_ms,amount_micro,currency,conflicted,boundary)
    VALUES ('work','openai','acct-1','chg-1',1,'w1','w1',1000,NULL,500,'USD',0,NULL);
  INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,started_ms,ended_ms,input_tokens,output_tokens)
    VALUES ('repo:r1','forge','pull-1',1,0,'openai','gpt',1000,1010,10,5);
  INSERT INTO period_summary(p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats)
    VALUES ('work','w1','day',0,'spend','v1','{}',1,'{"amount":500}');
`;

export const ALL_SIXTEEN_WRITES: readonly DrizzleSQL[] = [
  sql`INSERT INTO topics_used VALUES (1,1000)`,
  sql`INSERT INTO topic VALUES ('work','t1','active','full',1,2,1,1,1,'td1',1000,NULL)`,
  sql`INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t1','owner')`,
  sql`INSERT INTO topic_member VALUES ('work','person:22222222222222222222222222222222','t1','member')`,
  sql`INSERT INTO topic_lead VALUES ('work','t1',1,'person:11111111111111111111111111111111','session:11111111111111111111111111111111','kd1',1,1000,NULL,NULL)`,
  sql`INSERT INTO ask VALUES ('work','a1','t1','decision',1,1,'cd1','open','ordinary','opt-a','b1','phone','person:11111111111111111111111111111111',1,1,0,1000,2000,3000,NULL)`,
  sql`INSERT INTO ask VALUES ('work','a2','t1','task',1,1,'cd2','open','ordinary',NULL,'b1','computer','person:22222222222222222222222222222222',0,1,0,1001,NULL,NULL,NULL)`,
  sql`INSERT INTO ask_revision VALUES ('work','a1',1,'cd1','ev-obj-1',1000)`,
  sql`INSERT INTO ask_answer VALUES ('work','a1',1,1,'cd1','opt-a','person:11111111111111111111111111111111',NULL,'browser','ans-d1',1100,NULL,NULL)`,
  sql`INSERT INTO ask_link VALUES ('work','t1','a1','affects','a2','opt-a',1)`,
  sql`INSERT INTO ask_cause VALUES ('work','a2','answer','a1',1,1100,NULL)`,
  sql`INSERT INTO subject_link VALUES ('work','t1','a1','repo:r1','pr:42','about','merged')`,
  sql`INSERT INTO shelf_item VALUES ('work','sh1','person:11111111111111111111111111111111','nd1','sd1',1)`,
  sql`INSERT INTO shelf_banned VALUES ('work','sha256:secret',1200)`,
  sql`INSERT INTO shelf_version VALUES ('work','sh1',1,'page','sha256:m1','sha256:st1',4096,'tx1','session:11111111111111111111111111111111',NULL,0,1000,'person:11111111111111111111111111111111',NULL,NULL,NULL)`,
  sql`INSERT INTO topic_shelf VALUES ('work','t1','sh1',1,1,1050)`,
  sql`INSERT INTO citation VALUES ('work','a1',1,'sh1',1,'opt-a')`,
  sql`INSERT INTO entry_comment VALUES ('work','c1','t1','a1',1,'person:22222222222222222222222222222222','session:22222222222222222222222222222222',1,1,'cmtd1',1150,NULL)`,
];

export const READER_DATASET = `
  INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL);
  INSERT INTO topics_used VALUES (1,100);
  INSERT INTO topic VALUES ('work','t-active','active','off',1,3,42,1,1,'td1',100,NULL);
  INSERT INTO topic VALUES ('work','t-archived','archived','off',1,1,1,0,1,'td2',100,NULL);
  INSERT INTO topic VALUES ('work','t-private','active','off',1,1,1,0,1,'td3',100,NULL);
  INSERT INTO topic VALUES ('work','t-deleted','deleted','off',1,1,2,0,1,'td4',100,NULL);

  INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t-active','owner');
  INSERT INTO topic_member VALUES ('work','person:44444444444444444444444444444444','t-active','may-lead');
  INSERT INTO topic_member VALUES ('work','person:22222222222222222222222222222222','t-active','member');
  INSERT INTO topic_member VALUES ('work','person:33333333333333333333333333333333','t-active','asked');
  INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t-archived','owner');
  INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t-private','owner');
  INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t-deleted','owner');
  INSERT INTO topic_member VALUES ('work','person:22222222222222222222222222222222','t-deleted','member');
  INSERT INTO topic_member VALUES ('work','person:33333333333333333333333333333333','t-deleted','asked');

  -- Asks in t-active: mix of stopped, due_ms (null & non-null), closed_ms, blocked, protected, task
  INSERT INTO ask VALUES ('work','a-stop-due','t-active','decision',1,1,'d1','open','ordinary','o1','b1','phone','person:11111111111111111111111111111111',1,1,0,100,300,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-stop-nodue','t-active','decision',2,1,'d2','open','ordinary','o1','b1','phone','person:11111111111111111111111111111111',1,1,0,90,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-due-early','t-active','decision',3,1,'d3','open','ordinary','o1','b1','phone','person:11111111111111111111111111111111',0,1,0,110,200,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-due-none','t-active','decision',4,1,'d4','open','ordinary','o1','b1','phone','person:11111111111111111111111111111111',0,1,0,95,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-blocked','t-active','decision',5,1,'d5','open','ordinary','o1','b1','phone','person:11111111111111111111111111111111',1,1,0,80,100,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-protected','t-active','decision',6,1,'d6','open','protected','o1','b1','computer','person:11111111111111111111111111111111',0,1,0,120,NULL,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-d41','t-active','decision',41,2,'d41-r2','answered','ordinary','o1','b2','phone','person:33333333333333333333333333333333',0,1,1,130,NULL,NULL,250);
  INSERT INTO ask VALUES ('work','a-asked-open','t-active','decision',42,2,'d42-r2','open','ordinary','o1','b2','phone','person:33333333333333333333333333333333',0,1,0,140,400,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-task','t-active','task',1,1,'t1','open','ordinary',NULL,'b2','computer','person:22222222222222222222222222222222',0,1,0,150,500,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-protected-task','t-active','task',2,1,'pt1','open','protected',NULL,'b2','computer','person:22222222222222222222222222222222',0,1,0,155,600,NULL,NULL);
  -- Ask in archived topic (must not appear in waitingTopicAsks)
  INSERT INTO ask VALUES ('work','a-arch','t-archived','decision',1,1,'da','open','ordinary','o1','b3','phone','person:11111111111111111111111111111111',1,1,0,50,100,NULL,NULL);
  -- Ask in private topic (outsider and person:22222222222222222222222222222222 must not see)
  INSERT INTO ask VALUES ('work','a-priv','t-private','decision',1,1,'dp','open','ordinary','o1','b4','phone','person:11111111111111111111111111111111',1,1,0,50,100,NULL,NULL);
  -- Asks in deleted topic (hidden at once from every reader)
  INSERT INTO ask VALUES ('work','a-del-1','t-deleted','decision',1,1,'dd1','open','ordinary','o1','b5','phone','person:11111111111111111111111111111111',1,1,0,60,100,NULL,NULL);
  INSERT INTO ask VALUES ('work','a-del-2','t-deleted','decision',2,1,'dd2','open','ordinary','o1','b5','phone','person:33333333333333333333333333333333',0,1,1,70,200,NULL,NULL);

  INSERT INTO ask_revision VALUES ('work','a-d41',1,'d41-r1','obj-d41-1',130);
  INSERT INTO ask_revision VALUES ('work','a-d41',2,'d41-r2','obj-d41-2',135);
  INSERT INTO ask_revision VALUES ('work','a-asked-open',1,'d42-r1','obj-d42-1',140);
  INSERT INTO ask_revision VALUES ('work','a-asked-open',2,'d42-r2','obj-d42-2',145);
  INSERT INTO ask_revision VALUES ('work','a-stop-due',1,'d1','obj-1',100);
  INSERT INTO ask_revision VALUES ('work','a-del-1',1,'dd1','obj-dd1',60);
  INSERT INTO ask_revision VALUES ('work','a-del-2',1,'dd2','obj-dd2',70);

  INSERT INTO ask_answer VALUES ('work','a-d41',1,1,'d41-r1','o1','person:33333333333333333333333333333333',NULL,'browser',NULL,250,NULL,NULL);
  INSERT INTO ask_answer VALUES ('work','a-asked-open',1,1,'d42-r1','o1','person:11111111111111111111111111111111',NULL,'browser',NULL,255,NULL,NULL);
  INSERT INTO ask_answer VALUES ('work','a-asked-open',2,2,'d42-r2','o1','person:11111111111111111111111111111111',NULL,'browser',NULL,260,NULL,NULL);
  INSERT INTO ask_answer VALUES ('work','a-del-2',1,1,'dd2','o1','person:33333333333333333333333333333333',NULL,'browser',NULL,270,NULL,NULL);

  -- a-stop-due blocks a-blocked, and affects a-due-none on option o1
  INSERT INTO ask_link VALUES ('work','t-active','a-stop-due','blocks','a-blocked','',0);
  INSERT INTO ask_link VALUES ('work','t-active','a-stop-due','affects','a-due-none','o1',1);
  INSERT INTO ask_link VALUES ('work','t-active','a-stop-due','affects','a-asked-open','o1',1);
  INSERT INTO ask_link VALUES ('work','t-active','a-asked-open','affects','a-d41','o1',1);
  INSERT INTO ask_link VALUES ('work','t-active','a-asked-open','affects','a-stop-due','o1',0);
  INSERT INTO ask_link VALUES ('work','t-deleted','a-del-1','blocks','a-del-2','',0);

  -- Subject link on merged PR
  INSERT INTO subject_link VALUES ('work','t-active','a-stop-due','repo:r1','pr:99','about','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-asked-open','repo:r1','pr:99','holds-up','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-d41','repo:r1','pr:99','about','merged');
  INSERT INTO subject_link VALUES ('work','t-private','a-priv','repo:r1','pr:99','about','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-stop-due','repo:r1','pr:dup','about','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-stop-due','repo:r1','pr:dup','holds-up','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-due-early','repo:r1','pr:dup','about','merged');
  INSERT INTO subject_link VALUES ('work','t-deleted','a-del-1','repo:r1','pr:del','about','merged');
  INSERT INTO subject_link VALUES ('work','t-active','a-priv','repo:r1','pr:cross','about','merged');

  -- Shelf items and versions
  INSERT INTO shelf_item VALUES ('work','sh-shared','person:11111111111111111111111111111111','nd-s',NULL,3);
  INSERT INTO shelf_item VALUES ('work','sh-pinned','person:11111111111111111111111111111111','nd-p',NULL,1);
  INSERT INTO shelf_item VALUES ('work','sh-private','person:11111111111111111111111111111111','nd-x',NULL,1);
  INSERT INTO shelf_item VALUES ('work','sh-del-only','person:11111111111111111111111111111111','nd-d',NULL,1);
  INSERT INTO shelf_version VALUES ('work','sh-shared',1,'page','m-s1',NULL,100,'t-s1',NULL,NULL,0,100,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_version VALUES ('work','sh-shared',2,'page','m-s2','still-banned-2',200,'t-s2',NULL,NULL,0,110,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_version VALUES ('work','sh-shared',3,'page','m-s3','still-clean-3',300,'t-s3',NULL,NULL,0,120,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_version VALUES ('work','sh-del-only',1,'page','m-d1',NULL,150,'t-d1',NULL,NULL,0,107,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_version VALUES ('work','sh-pinned',1,'picture','m-p1',NULL,400,'t-p1',NULL,NULL,0,105,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_version VALUES ('work','sh-private',1,'pdf','m-x1',NULL,500,'t-x1',NULL,NULL,0,106,NULL,NULL,NULL,NULL);
  INSERT INTO shelf_banned VALUES ('work','m-p1',150);
  INSERT INTO shelf_banned VALUES ('work','still-banned-2',205);

  -- Shared into t-active starting from version 2 (version 1 stays private unless cited)
  INSERT INTO topic_shelf VALUES ('work','t-active','sh-shared',2,0,200);
  INSERT INTO topic_shelf VALUES ('work','t-active','sh-pinned',1,1,150);
  INSERT INTO topic_shelf VALUES ('work','t-deleted','sh-del-only',1,0,125);

  -- Citations:
  -- a-d41 rev 1 (answered by person:33333333333333333333333333333333) cites sh-shared v1 (before from_version!)
  INSERT INTO citation VALUES ('work','a-d41',1,'sh-shared',1,'o1');
  INSERT INTO citation VALUES ('work','a-d41',1,'sh-shared',1,'o2');
  -- a-asked-open rev 1 (old, NOT current, NOT answered) cites sh-private v1
  INSERT INTO citation VALUES ('work','a-asked-open',1,'sh-private',1,'');
  -- a-asked-open rev 2 (current for person:33333333333333333333333333333333) cites sh-pinned v1
  INSERT INTO citation VALUES ('work','a-asked-open',2,'sh-pinned',1,'');
  -- a-stop-due rev 1 (assigned to person:11111111111111111111111111111111, NOT person:33333333333333333333333333333333) cites sh-shared v2
  INSERT INTO citation VALUES ('work','a-stop-due',1,'sh-shared',2,'');
  INSERT INTO citation VALUES ('work','a-del-2',1,'sh-del-only',1,'');

  -- Timeline events
  INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work','topic-event','t-active',1,'t-active',100,'{"kind":"created"}'),
           ('work','topic-event','t-active',2,'t-active',110,'{"kind":"journal"}'),
           ('work','topic-event','t-private',1,'t-private',100,'{"kind":"created"}'),
           ('work','topic-event','t-deleted',1,'t-deleted',120,'{"kind":"created"}');
`;

export function seedSqliteVersion(version: number): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const step of migrations.slice(0, version)) db.exec(step);
  db.exec(`PRAGMA main.application_id = ${HUB_APPLICATION_ID}`);
  db.exec(`PRAGMA main.user_version = ${version}`);
  return db;
}

export function sqliteTableNames(db: Database): string[] {
  return db
    .query<{ name: string }, []>(
      "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
}

export function sqliteDump(
  db: Database,
  tables: readonly string[],
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const table of tables) {
    const cols = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_info(?) ORDER BY cid",
      )
      .all(table)
      .map(({ name }) => `"${name}"`)
      .join(",");
    out[table] = db
      .query(
        `SELECT json_array(${cols}) AS row FROM "${table}" ORDER BY ${cols}`,
      )
      .all()
      .map((r) => (r as { row: string }).row);
  }
  return out;
}

export async function pgDump(
  sqlClient: SQL,
  tables: readonly string[],
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of tables) {
    const cols = (
      await sqlClient.unsafe(
        `SELECT a.attname AS name FROM pg_attribute a
         WHERE a.attrelid='${table}'::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'rowid'
         ORDER BY a.attnum`,
      )
    ).map((r: { name: string }) => r.name);
    const select = cols.map((c: string) => `"${c}"`).join(",");
    const rows = await sqlClient.unsafe(
      `SELECT ${select} FROM "${table}" ORDER BY ${select}`,
    );
    out[table] = rows.map((row: Record<string, unknown>) =>
      JSON.stringify(
        cols.map((c: string) => {
          const v = row[c];
          return typeof v === "bigint" ? Number(v) : v;
        }),
      ),
    );
  }
  return out;
}

const P_OWNER = "person:11111111111111111111111111111111";
const P_MEMBER = "person:22222222222222222222222222222222";
const P_ASKED = "person:33333333333333333333333333333333";
const P_LEAD = "person:44444444444444444444444444444444";
const P_OUTSIDER = "person:55555555555555555555555555555555";

export function runAllReaders(reads: ReturnType<typeof topicReadOperations>) {
  return {
    ownerWaiting: reads.waitingTopicAsks(P_OWNER).map((a) => a.askId),
    ownerWaitingCount: reads.countWaitingTopicAsks(P_OWNER),
    askedWaiting: reads.waitingTopicAsks(P_ASKED).map((a) => a.askId),
    outsiderWaiting: reads.waitingTopicAsks(P_OUTSIDER),
    outsiderWaitingCount: reads.countWaitingTopicAsks(P_OUTSIDER),
    answerableOwnerOwn: reads.answerableTopicAsk({
      actor: P_OWNER,
      askId: "a-stop-due",
      revision: 1,
      contentDigest: "d1",
      answerSeen: 0,
    }),
    answerableOwnerForAsked: reads.answerableTopicAsk({
      actor: P_OWNER,
      askId: "a-asked-open",
      revision: 2,
      contentDigest: "d42-r2",
      answerSeen: 0,
    }),
    answerableMemberForOther: reads.answerableTopicAsk({
      actor: P_MEMBER,
      askId: "a-stop-due",
      revision: 1,
      contentDigest: "d1",
      answerSeen: 0,
    }),
    answerableBlocked: reads.answerableTopicAsk({
      actor: P_OWNER,
      askId: "a-blocked",
      revision: 1,
      contentDigest: "d5",
      answerSeen: 0,
    }),
    answerableProtected: reads.answerableTopicAsk({
      actor: P_OWNER,
      askId: "a-protected",
      revision: 1,
      contentDigest: "d6",
      answerSeen: 0,
    }),
    answerableTask: reads.answerableTopicAsk({
      actor: P_MEMBER,
      askId: "a-task",
      revision: 1,
      contentDigest: "t1",
      answerSeen: 0,
      kind: "task",
    }),
    answerableProtectedTask: reads.answerableTopicAsk({
      actor: P_MEMBER,
      askId: "a-protected-task",
      revision: 1,
      contentDigest: "pt1",
      answerSeen: 0,
      kind: "task",
    }),
    answerableOutsider: reads.answerableTopicAsk({
      actor: P_OUTSIDER,
      askId: "a-stop-due",
      revision: 1,
      contentDigest: "d1",
      answerSeen: 0,
    }),
    pageOwner: reads.topicPageAsks(P_OWNER, "t-active").map((a) => a.askId),
    pageOwnerCount: reads.countTopicAsks(P_OWNER, "t-active"),
    pageAsked: reads.topicPageAsks(P_ASKED, "t-active").map((a) => a.askId),
    pageAskedCount: reads.countTopicAsks(P_ASKED, "t-active"),
    pageOutsider: reads.topicPageAsks(P_OUTSIDER, "t-active"),
    pageOutsiderCount: reads.countTopicAsks(P_OUTSIDER, "t-active"),
    timelineOwner: reads
      .topicPageTimeline(P_OWNER, "t-active", 0)
      .map((e) => e.revision),
    timelineLead: reads
      .topicPageTimeline(P_LEAD, "t-active", 0)
      .map((e) => e.revision),
    timelineMember: reads
      .topicPageTimeline(P_MEMBER, "t-active", 0)
      .map((e) => e.revision),
    timelineAsked: reads.topicPageTimeline(P_ASKED, "t-active", 0),
    timelineOutsider: reads.topicPageTimeline(P_OUTSIDER, "t-active", 0),
    shelfMember: (() => {
      const r = reads.topicShelfItems(P_MEMBER, "t-active");
      return {
        items: r.items.map((s) => `${s.shelfId}@${s.latest}`),
        more: r.more,
      };
    })(),
    shelfMemberLimit1: (() => {
      const r = reads.topicShelfItems(P_MEMBER, "t-active", 1);
      return {
        items: r.items.map((s) => `${s.shelfId}@${s.latest}`),
        more: r.more,
      };
    })(),
    shelfAsked: reads.topicShelfItems(P_ASKED, "t-active"),
    shelfOutsider: reads.topicShelfItems(P_OUTSIDER, "t-active"),
    subjectOwner: (() => {
      const r = reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:99");
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    subjectMember: (() => {
      const r = reads.openAsksForSubject(P_MEMBER, "repo:r1", "pr:99");
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    subjectAsked: (() => {
      const r = reads.openAsksForSubject(P_ASKED, "repo:r1", "pr:99");
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    subjectOutsider: reads.openAsksForSubject(P_OUTSIDER, "repo:r1", "pr:99"),
    effectsMember: reads.answerEffects(P_MEMBER, "a-stop-due", "o1"),
    effectsMemberLimit2: reads.answerEffects(P_MEMBER, "a-stop-due", "o1", 2),
    effectsAskedOnOwnerAsk: reads.answerEffects(P_ASKED, "a-stop-due", "o1"),
    effectsAskedOnOwnAsk: reads.answerEffects(P_ASKED, "a-asked-open", "o1"),
    effectsMemberOnAskedAsk: reads.answerEffects(
      P_MEMBER,
      "a-asked-open",
      "o1",
    ),
    effectsOutsider: reads.answerEffects(P_OUTSIDER, "a-stop-due", "o1"),
    d41Member: reads.topicAskByNumber(P_MEMBER, "t-active", "decision", 41)
      ?.askId,
    d41Asked: reads.topicAskByNumber(P_ASKED, "t-active", "decision", 41)
      ?.askId,
    d41OtherAsked: reads.topicAskByNumber(P_ASKED, "t-active", "decision", 1)
      ?.askId,
    d41Outsider: reads.topicAskByNumber(P_OUTSIDER, "t-active", "decision", 41)
      ?.askId,
    evidenceAsked: (() => {
      const r = reads.answerEvidence(P_ASKED, "a-d41", 1);
      return {
        items: r.items.map((e) => `${e.shelfId}@${e.version}:${e.optionId}`),
        more: r.more,
      };
    })(),
    evidenceAskedLimit1: (() => {
      const r = reads.answerEvidence(P_ASKED, "a-d41", 1, 1);
      return {
        items: r.items.map((e) => `${e.shelfId}@${e.version}:${e.optionId}`),
        more: r.more,
      };
    })(),
    evidenceAskedOldByOwner: (() => {
      const r = reads.answerEvidence(P_ASKED, "a-asked-open", 1);
      return {
        items: r.items.map((e) => `${e.shelfId}@${e.version}:${e.optionId}`),
        more: r.more,
      };
    })(),
    evidenceMemberOldByOwner: (() => {
      const r = reads.answerEvidence(P_MEMBER, "a-asked-open", 1);
      return {
        items: r.items.map((e) => `${e.shelfId}@${e.version}:${e.optionId}`),
        more: r.more,
      };
    })(),
    evidenceAskedCurrentByOwner: (() => {
      const r = reads.answerEvidence(P_ASKED, "a-asked-open", 2);
      return {
        items: r.items.map((e) => `${e.shelfId}@${e.version}:${e.optionId}`),
        more: r.more,
      };
    })(),
    evidenceOutsider: reads.answerEvidence(P_OUTSIDER, "a-d41", 1),
    // Point 5: duplicate subject_link roles (about + holds-up) + limit
    subjectDupAll: (() => {
      const r = reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:dup", 10);
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    subjectDupLimit1: (() => {
      const r = reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:dup", 1);
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    subjectDupLimit2: (() => {
      const r = reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:dup", 2);
      return { items: r.items.map((a) => a.askId), more: r.more };
    })(),
    // Point 7: cross-topic subject_link must never leak another topic ask
    subjectCrossMember: reads.openAsksForSubject(
      P_MEMBER,
      "repo:r1",
      "pr:cross",
    ),
    subjectCrossOwner: reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:cross"),
    // Point 1: deleted topic hidden from all 9 readers; owner still opens own shelf item; archived stays readable
    deletedPageMember: reads.topicPageAsks(P_MEMBER, "t-deleted"),
    deletedCountAsked: reads.countTopicAsks(P_ASKED, "t-deleted"),
    deletedTimelineOwner: reads.topicPageTimeline(P_OWNER, "t-deleted", 0),
    deletedShelfMember: reads.topicShelfItems(P_MEMBER, "t-deleted"),
    deletedSubjectOwner: reads.openAsksForSubject(P_OWNER, "repo:r1", "pr:del"),
    deletedEffectsOwner: reads.answerEffects(P_OWNER, "a-del-1", ""),
    deletedByNumberOwner: reads.topicAskByNumber(
      P_OWNER,
      "t-deleted",
      "decision",
      1,
    ),
    deletedEvidenceAsked: reads.answerEvidence(P_ASKED, "a-del-2", 1),
    deletedShelfOpenMember: reads.canOpenShelfVersion(
      P_MEMBER,
      "sh-del-only",
      1,
    ),
    deletedShelfOpenAsked: reads.canOpenShelfVersion(P_ASKED, "sh-del-only", 1),
    deletedShelfOpenOwner: reads.canOpenShelfVersion(P_OWNER, "sh-del-only", 1)
      ?.manifestDigest,
    archivedPageOwner: reads
      .topicPageAsks(P_OWNER, "t-archived")
      .map((a) => a.askId),
    // Point 6: still_digest banned on sh-shared@2, unbanned on sh-shared@3
    openOwnerStillBanned: reads.canOpenShelfVersion(P_OWNER, "sh-shared", 2)
      ?.banned,
    openMemberStillBanned: reads.canOpenShelfVersion(P_MEMBER, "sh-shared", 2)
      ?.banned,
    openOwnerStillClean: reads.canOpenShelfVersion(P_OWNER, "sh-shared", 3)
      ?.banned,
    // canOpenShelfVersion matrix
    openOwnerPrivate: reads.canOpenShelfVersion(P_OWNER, "sh-private", 1)
      ?.manifestDigest,
    openMemberSharedV2: reads.canOpenShelfVersion(P_MEMBER, "sh-shared", 2)
      ?.manifestDigest,
    openMemberSharedV1Cited: reads.canOpenShelfVersion(P_MEMBER, "sh-shared", 1)
      ?.manifestDigest,
    openMemberPrivateCited: reads.canOpenShelfVersion(P_MEMBER, "sh-private", 1)
      ?.manifestDigest,
    openMemberPinnedBanned: reads.canOpenShelfVersion(P_MEMBER, "sh-pinned", 1)
      ?.banned,
    openAskedCurrentCited: reads.canOpenShelfVersion(P_ASKED, "sh-pinned", 1)
      ?.manifestDigest,
    openAskedAnsweredCited: reads.canOpenShelfVersion(P_ASKED, "sh-shared", 1)
      ?.manifestDigest,
    openAskedOldUnanswered: reads.canOpenShelfVersion(P_ASKED, "sh-private", 1),
    openAskedOtherAskCited: reads.canOpenShelfVersion(P_ASKED, "sh-shared", 2),
    openAskedSharedUncited: reads.canOpenShelfVersion(P_ASKED, "sh-shared", 3),
    openOutsiderShared: reads.canOpenShelfVersion(P_OUTSIDER, "sh-shared", 3),
    openOutsiderCited: reads.canOpenShelfVersion(P_OUTSIDER, "sh-pinned", 1),
  };
}

export function assertReaderResults(result: ReturnType<typeof runAllReaders>) {
  // Ordering with NULLS LAST & blocked/archived exclusion
  expect(result.ownerWaiting).toEqual([
    "a-priv",
    "a-stop-due",
    "a-stop-nodue",
    "a-due-early",
    "a-due-none",
    "a-protected",
  ]);
  expect(result.ownerWaitingCount).toBe(6);
  expect(result.askedWaiting).toEqual(["a-asked-open"]);
  expect(result.outsiderWaiting).toEqual([]);
  expect(result.outsiderWaitingCount).toBe(0);

  // Answer eligibility: owner, assignee, blocked, protected, task, outsider
  expect(result.answerableOwnerOwn).toBe("a-stop-due");
  expect(result.answerableOwnerForAsked).toBe("a-asked-open");
  expect(result.answerableMemberForOther).toBeUndefined();
  expect(result.answerableBlocked).toBeUndefined();
  expect(result.answerableProtected).toBeUndefined();
  expect(result.answerableTask).toBe("a-task");
  expect(result.answerableProtectedTask).toBeUndefined();
  expect(result.answerableOutsider).toBeUndefined();

  // Topic page asks & counts: closed_ms NULLS LAST, asked sees only their own, outsider gets 0
  expect(result.pageOwner).toEqual([
    "a-stop-due",
    "a-stop-nodue",
    "a-due-early",
    "a-due-none",
    "a-blocked",
    "a-protected",
    "a-asked-open",
    "a-task",
    "a-protected-task",
    "a-d41",
  ]);
  expect(result.pageOwnerCount).toBe(10);
  expect(result.pageAsked).toEqual(["a-asked-open", "a-d41"]);
  expect(result.pageAskedCount).toBe(2);
  expect(result.pageOutsider).toEqual([]);
  expect(result.pageOutsiderCount).toBe(0);

  // Timeline (Owner and May lead only until journal events are marked) & topic shelf
  expect(result.timelineOwner).toEqual([1, 2]);
  expect(result.timelineLead).toEqual([1, 2]);
  expect(result.timelineMember).toEqual([]);
  expect(result.timelineAsked).toEqual([]);
  expect(result.timelineOutsider).toEqual([]);
  expect(result.shelfMember).toEqual({
    items: ["sh-pinned@1", "sh-shared@3"],
    more: false,
  });
  expect(result.shelfMemberLimit1).toEqual({
    items: ["sh-pinned@1"],
    more: true,
  });
  expect(result.shelfAsked).toEqual({ items: [], more: false });
  expect(result.shelfOutsider).toEqual({ items: [], more: false });

  // Subject links, effects, D41, answer evidence
  expect(result.subjectOwner).toEqual({
    items: ["a-priv", "a-stop-due", "a-asked-open"],
    more: false,
  });
  expect(result.subjectMember).toEqual({
    items: ["a-stop-due", "a-asked-open"],
    more: false,
  });
  expect(result.subjectAsked).toEqual({
    items: ["a-asked-open"],
    more: false,
  });
  expect(result.subjectOutsider).toEqual({ items: [], more: false });
  expect(result.effectsMember).toEqual({
    items: [
      {
        relation: "affects",
        peerId: "a-asked-open",
        optionId: "o1",
        closes: true,
      },
      {
        relation: "affects",
        peerId: "a-due-none",
        optionId: "o1",
        closes: true,
      },
      { relation: "blocks", peerId: "a-blocked", optionId: "", closes: false },
    ],
    more: false,
  });
  expect(result.effectsMemberLimit2).toEqual({
    items: [
      {
        relation: "affects",
        peerId: "a-asked-open",
        optionId: "o1",
        closes: true,
      },
      {
        relation: "affects",
        peerId: "a-due-none",
        optionId: "o1",
        closes: true,
      },
    ],
    more: true,
  });
  // Asked cannot probe links of an ask addressed to someone else, nor see peers addressed to others
  expect(result.effectsAskedOnOwnerAsk).toEqual({ items: [], more: false });
  expect(result.effectsAskedOnOwnAsk).toEqual({
    items: [
      { relation: "affects", peerId: "a-d41", optionId: "o1", closes: true },
    ],
    more: false,
  });
  expect(result.effectsMemberOnAskedAsk).toEqual({
    items: [
      { relation: "affects", peerId: "a-d41", optionId: "o1", closes: true },
      {
        relation: "affects",
        peerId: "a-stop-due",
        optionId: "o1",
        closes: false,
      },
    ],
    more: false,
  });
  expect(result.effectsOutsider).toEqual({ items: [], more: false });
  expect(result.d41Member).toBe("a-d41");
  expect(result.d41Asked).toBe("a-d41");
  expect(result.d41OtherAsked).toBeUndefined();
  expect(result.d41Outsider).toBeUndefined();
  expect(result.evidenceAsked).toEqual({
    items: ["sh-shared@1:o1", "sh-shared@1:o2"],
    more: false,
  });
  expect(result.evidenceAskedLimit1).toEqual({
    items: ["sh-shared@1:o1"],
    more: true,
  });
  expect(result.evidenceAskedOldByOwner).toEqual({ items: [], more: false });
  expect(result.evidenceMemberOldByOwner).toEqual({
    items: ["sh-private@1:"],
    more: false,
  });
  expect(result.evidenceAskedCurrentByOwner).toEqual({
    items: ["sh-pinned@1:"],
    more: false,
  });
  expect(result.evidenceOutsider).toEqual({ items: [], more: false });

  // Subject link deduplication across roles and cross-topic guard (a.topic_id = sl.topic_id)
  expect(result.subjectDupAll).toEqual({
    items: ["a-stop-due", "a-due-early"],
    more: false,
  });
  expect(result.subjectDupLimit1).toEqual({
    items: ["a-stop-due"],
    more: true,
  });
  expect(result.subjectDupLimit2).toEqual({
    items: ["a-stop-due", "a-due-early"],
    more: false,
  });
  expect(result.subjectCrossMember).toEqual({ items: [], more: false });
  expect(result.subjectCrossOwner).toEqual({ items: [], more: false });

  // Deleted topic hidden across all 9 readers; owner still opens own shelf item; archived stays readable
  expect(result.deletedPageMember).toEqual([]);
  expect(result.deletedCountAsked).toBe(0);
  expect(result.deletedTimelineOwner).toEqual([]);
  expect(result.deletedShelfMember).toEqual({ items: [], more: false });
  expect(result.deletedSubjectOwner).toEqual({ items: [], more: false });
  expect(result.deletedEffectsOwner).toEqual({ items: [], more: false });
  expect(result.deletedByNumberOwner).toBeUndefined();
  expect(result.deletedEvidenceAsked).toEqual({ items: [], more: false });
  expect(result.deletedShelfOpenMember).toBeUndefined();
  expect(result.deletedShelfOpenAsked).toBeUndefined();
  expect(result.deletedShelfOpenOwner).toBe("m-d1");
  expect(result.archivedPageOwner).toEqual(["a-arch"]);

  // Ban on still_digest (not just manifest_digest)
  expect(result.openOwnerStillBanned).toBe(true);
  expect(result.openMemberStillBanned).toBe(true);
  expect(result.openOwnerStillClean).toBe(false);

  // Shelf version access matrix
  expect(result.openOwnerPrivate).toBe("m-x1");
  expect(result.openMemberSharedV2).toBe("m-s2");
  expect(result.openMemberSharedV1Cited).toBe("m-s1");
  expect(result.openMemberPrivateCited).toBe("m-x1");
  expect(result.openMemberPinnedBanned).toBe(true);
  expect(result.openAskedCurrentCited).toBe("m-p1");
  expect(result.openAskedAnsweredCited).toBe("m-s1");
  expect(result.openAskedOldUnanswered).toBeUndefined();
  expect(result.openAskedOtherAskCited).toBeUndefined();
  expect(result.openAskedSharedUncited).toBeUndefined();
  expect(result.openOutsiderShared).toBeUndefined();
  expect(result.openOutsiderCited).toBeUndefined();
}

/** Seed one ask with 100 `affects` links, 1 `blocks` link and 1 `replaces`
 * link that closes a peer, proving default limit=100 marks `more: true`
 * instead of silently dropping the `blocks` and `replaces` rows. */
export function effectsOverflowSeed(): string {
  const stmts = [
    `INSERT INTO topic VALUES ('work','t-ov','active','off',1,1,103,0,1,'td-ov',100,NULL);`,
    `INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t-ov','owner');`,
    `INSERT INTO ask VALUES ('work','a-ov-src','t-ov','decision',1,1,'ov-src','open','ordinary','o1','b-ov','phone','person:11111111111111111111111111111111',0,1,0,100,NULL,NULL,NULL);`,
  ];
  for (let i = 1; i <= 100; i++) {
    const id = `a-ov-${String(i).padStart(3, "0")}`;
    stmts.push(
      `INSERT INTO ask VALUES ('work','${id}','t-ov','decision',${i + 1},1,'cd-${i}','open','ordinary',NULL,'b-ov','phone','person:11111111111111111111111111111111',0,1,0,${100 + i},NULL,NULL,NULL);`,
    );
    stmts.push(
      `INSERT INTO ask_link VALUES ('work','t-ov','a-ov-src','affects','${id}','o1',0);`,
    );
  }
  stmts.push(
    `INSERT INTO ask VALUES ('work','a-ov-blk','t-ov','decision',102,1,'cd-blk','open','ordinary',NULL,'b-ov','phone','person:11111111111111111111111111111111',0,1,0,201,NULL,NULL,NULL);`,
    `INSERT INTO ask_link VALUES ('work','t-ov','a-ov-src','blocks','a-ov-blk','',0);`,
    `INSERT INTO ask VALUES ('work','a-ov-rep','t-ov','decision',103,1,'cd-rep','open','ordinary',NULL,'b-ov','phone','person:11111111111111111111111111111111',0,1,0,202,NULL,NULL,NULL);`,
    `INSERT INTO ask_link VALUES ('work','t-ov','a-ov-src','replaces','a-ov-rep','',1);`,
  );
  return stmts.join("\n");
}

export function assertEffectsOverflowMarked(
  reads: ReturnType<typeof topicReadOperations>,
) {
  const cut = reads.answerEffects(P_OWNER, "a-ov-src", "o1");
  expect(cut.items).toHaveLength(100);
  expect(cut.items.every((e) => e.relation === "affects")).toBe(true);
  expect(cut.more).toBe(true);

  const full = reads.answerEffects(P_OWNER, "a-ov-src", "o1", 102);
  expect(full.items).toHaveLength(102);
  expect(full.more).toBe(false);
  expect(full.items).toContainEqual({
    relation: "blocks",
    peerId: "a-ov-blk",
    optionId: "",
    closes: false,
  });
  expect(full.items).toContainEqual({
    relation: "replaces",
    peerId: "a-ov-rep",
    optionId: "",
    closes: true,
  });
}
