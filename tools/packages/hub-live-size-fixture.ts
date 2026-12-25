// Scope: made-up work of the size a busy Hub keeps: 12,000 attempts of two
// machines, their effects, offers, reports and source records, and 216 open
// Work items. Nothing in it comes from a real Hub.
import type { Database } from "bun:sqlite";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const HOUR = 3_600_000;
export const MACHINES = ["d".repeat(32), "e".repeat(32)] as const;
const FIRST = 1_000;
const ISSUES = 3_000;
const TRIES = 4;
export const LIVE_ATTEMPTS = ISSUES * TRIES;
/** Open issues in the queue, then issues whose pull request is open. */
const QUEUED = 126;
const REVIEWED = 90;
export const LIVE_ITEMS = QUEUED + REVIEWED;
export const QUEUED_ISSUE = `issue:github.com:1001:${FIRST}`;
export const REVIEWED_PULL = FIRST + QUEUED;
const LAST = FIRST + ISSUES - 1;
const LAST_REVIEWED = REVIEWED_PULL + REVIEWED - 1;
const RUNNING = 8;
/** Trusted reads that confirmed each item. */
const READS = 12;

const TRACKER = "tracker:github.com";
const REPO = 'repo:["github.com","1001"]';

/** Numbers `first..last` as `n`, and `count` tries of each as `a`. */
const numbers = (first: number, last: number, count = 1) =>
  `WITH RECURSIVE issues(n) AS (VALUES(${first}) UNION ALL SELECT n+1 FROM issues WHERE n<${last}),
    tries(a) AS (VALUES(1) UNION ALL SELECT a+1 FROM tries WHERE a<${count})`;

/** Hours since each piece of work ended: the newest merges are open to 14 days. */
const ENDED = `(${HOUR}*(n%1400+1)+${HOUR}*(${TRIES}-a)/8)`;

function seedItems(db: Database, now: number) {
  db.run(`${numbers(FIRST, LAST)}
    INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,
      evidence_rev,title,workflow,presence,priority,closed_ms)
    SELECT '${TRACKER}',json_array('1001',CAST(n AS TEXT)),'issue',
      CASE WHEN n<=${LAST_REVIEWED} THEN 'open' ELSE 'closed' END,'1001',CAST(n AS TEXT),'{}',n,
      'Issue '||n,CASE WHEN n<=${LAST_REVIEWED} THEN 'backlogged' ELSE 'done' END,'{}',n%4,
      CASE WHEN n<=${LAST_REVIEWED} THEN NULL ELSE ${now}-${HOUR}*(n%1400+1) END FROM issues`);
  const read = `json_object('revision',1,'trust','trusted','coverage','complete')`;
  db.run(`${numbers(REVIEWED_PULL, LAST)}
    INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,
      evidence_rev,title,presence,head_sha,base_sha,author,mergeable_state,closed_ms,
      approval_base_ref,forge_decision,approval_rev,approval_observed_ms,readiness_expires)
    SELECT '${REPO}',json_array('pull',n),'pull',
      CASE WHEN n<=${LAST_REVIEWED} THEN 'open' ELSE 'merged' END,'1001',n,
      json_object('approvalEvidence',${read},'comparison',${read},'pullLabels',${read}),n,
      'Pull '||n,'{}',printf('%040x',n),printf('%040x',1),'jig','clean',
      CASE WHEN n<=${LAST_REVIEWED} THEN NULL ELSE ${now}-${HOUR}*(n%1400+1) END,
      'main','none',1,1,CASE WHEN n<=${LAST_REVIEWED} THEN ${now}+${6 * HOUR} END FROM issues`);
  db.run(`${numbers(REVIEWED_PULL, LAST)}
    INSERT INTO item_edge SELECT '${REPO}',json_array('pull',n),'closes','${TRACKER}',
      json_array('1001',CAST(n AS TEXT)),'["forge","1001","closing"]','1' FROM issues`);
  db.run(`${numbers(FIRST, LAST, READS)}
    INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    SELECT i.p,'trusted-confirmation',i.item,a,i.item,${now}-${HOUR}*a,json_object(
      'capturedWatermark',0,'coverage','complete','evidenceRevision',a,'factFamilies',
      json_array('state','title','assignee','assigneeId','issueLabels'),'kind','tracker',
      'sourceRevision',${now}-${HOUR}*a,'sourceUpdatedAtMs',${now}-${HOUR}*(a+n%700),'version',1)
    FROM issues,tries,source_item AS i
    WHERE (i.p='${TRACKER}' AND i.item=json_array('1001',CAST(n AS TEXT)))
      OR (i.p='${REPO}' AND i.item=json_array('pull',n))`);
  db.run(`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    SELECT p,'pull-settlement',item,1,item,closed_ms,
      json_object('version',1,'outcome','merged','mergeSha',printf('%040x',pr_number+500000))
    FROM source_item WHERE p='${REPO}' AND source_state='merged'`);
  db.run(`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    SELECT p,'pull-readiness',item,1,item,${now},json_object('version',1,
      'authorityGeneration',(SELECT generation FROM instance_root),'evidenceRevision',evidence_rev,
      'expiresAtMs',${now}+${6 * HOUR},'quiet',json('true'),'headSha',head_sha,'baseSha',base_sha,
      'baseRef','main','verdict',json_object('reasons',json_array('review'),'checks','passed'),
      'facts',json_object('mergeable','MERGEABLE','managedBase','main','checks',json_array(),
        'policy',json_object('requiredChecks',json_array(),'holdLabels',json_array('hold'))))
    FROM source_item WHERE p='${REPO}' AND source_state='open' AND pr_number>=${REVIEWED_PULL}`);
}

/** The last try on an issue with a pull request is work of the pull itself:
 * a follow-up once it is merged, and a repair round before. */
const ON_PULL = `(a=${TRIES} AND n>=${REVIEWED_PULL})`;
const WORK = `CASE WHEN ${ON_PULL} THEN 'pull:github.com:1001:'||n ELSE 'issue:github.com:1001:'||n END`;
const ATTEMPT = `CASE WHEN ${ON_PULL} THEN 1 ELSE a END`;
const MACHINE = `CASE (n+a)%2 WHEN 0 THEN '${MACHINES[0]}' ELSE '${MACHINES[1]}' END`;
const LIVE = `(a=${TRIES} AND n<${FIRST + RUNNING})`;
const OPENED = `(a=${TRIES - 1} AND n>=${REVIEWED_PULL})`;
const DONE = `(${ON_PULL} OR ${OPENED})`;
const ALL_TRIES = numbers(FIRST, LAST, TRIES);

const purpose = `CASE WHEN NOT ${ON_PULL} THEN json_object('automatic',json('true'))
  WHEN n>${LAST_REVIEWED} THEN json_object('followup',json_object('mergeSha',
    printf('%040x',n+500000),'prNumber',n,'issue','issue:github.com:1001:'||n))
  ELSE json_object('round',json_object('task','review.respond','repo','sample/widgets','prNumber',n,
    'branch','work/'||n,'headSha',printf('%040x',n+900000),'baseSha',printf('%040x',1),
    'baseBranch','main','points',json_array(),'checks',json_array())) END`;

/** Every issue's attempts and those of its pull request, alternating between
 * the two machines. A queued issue's attempts all failed. */
function seedAttempts(db: Database, now: number) {
  db.run(`${numbers(FIRST, LAST)}
    INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,next_due,remaining,eligibility)
    SELECT 'work','issue:github.com:1001:'||n,
      json_array('${TRACKER}',json_array('1001',CAST(n AS TEXT))),n,${TRIES},NULL,1,
      CASE WHEN n BETWEEN ${FIRST + RUNNING} AND ${REVIEWED_PULL - 1}
        THEN json_object('pickupPosition',n-${FIRST}) ELSE '{}' END FROM issues
    UNION ALL SELECT 'work','pull:github.com:1001:'||n,json_array('${REPO}',json_array('pull',n)),
      n,${TRIES},NULL,1,'{}' FROM issues WHERE n>=${REVIEWED_PULL}`);
  db.run(`${ALL_TRIES}
    INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
    SELECT 'work','offer-'||n||'-'||a,${MACHINE},'boot',${WORK},1,a,'claimed',${now}-${ENDED},
      json_patch(${purpose},json_object('inputs',json_array(json_object('partition','${TRACKER}',
        'target',json_array('1001',CAST(n AS TEXT))||'')),'targets',json_array(json_object('kind',
        'branch','id',json_array('github.com','1001','work/'||n)||'')),
        'order',printf('%.*c',1500,'x'))) FROM issues,tries`);
  db.run(`${ALL_TRIES}
    INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
    SELECT 'work',${WORK},${ATTEMPT},${MACHINE},'boot',1,'lease-'||n||'-'||a,
      CASE WHEN ${LIVE} THEN ${now}+${6 * HOUR} ELSE ${now}-${ENDED} END,
      CASE WHEN ${LIVE} THEN NULL WHEN ${DONE} THEN 'completed' ELSE 'failed' END,
      ${now}-${ENDED}-${HOUR / 2} FROM issues,tries`);
  db.run(`${ALL_TRIES}
    INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev)
    SELECT 'work',${WORK},${ATTEMPT},'offer-'||n||'-'||a,1 FROM issues,tries`);
  const effect = (
    name: string,
    first: number,
    kind: string,
    target: string,
    status: string,
    evidence: string,
    condition = "1",
  ) =>
    db.run(`${ALL_TRIES}
      INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,
        digest,expires_ms,status,evidence,consumed_ms)
      SELECT 'work','${name}-'||n||'-'||a,${WORK},${ATTEMPT},printf('%032x',${first}+n*10+a),
        '${kind}',${target},'digest',1,${status},${evidence},1
      FROM issues,tries WHERE ${condition}`);
  effect(
    "launch",
    0,
    "launch",
    `json_object('workflow',CASE WHEN NOT ${ON_PULL} THEN 'pickup' WHEN n>${LAST_REVIEWED}
      THEN 'followup.execute' ELSE 'review.respond' END,'model','model-a',
      'route',json_object('account','main'))`,
    `CASE WHEN ${LIVE} THEN 'running' ELSE 'settled' END`,
    `CASE WHEN ${LIVE} THEN json_object('startedAtMs',${now}-${HOUR}) ELSE
      json_object('startedAtMs',${now}-${ENDED}-${HOUR / 2},'appliedProof',
        json_object('exitedAtMs',${now}-${ENDED})) END`,
  );
  effect(
    "push",
    100_000,
    "git.push",
    "json_object('repo','sample/widgets','branch','work/'||n)",
    "'confirmed-applied'",
    "'{}'",
    OPENED,
  );
  effect(
    "open",
    200_000,
    "forge.write",
    `json_object('action','pr-open','repo','sample/widgets','headBranch','work/'||n,
      'baseBranch','main')`,
    "'confirmed-applied'",
    "json_object('appliedProof',json_object('forgeRecordId',CAST(n AS TEXT)))",
    OPENED,
  );
}

/** What Health reads: a report of each ended attempt and each merge. */
function seedReports(db: Database, now: number) {
  const event = `json_array('result',${WORK},${ATTEMPT},'terminal')`;
  db.run(`${ALL_TRIES}
    INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,
      work_id,attempt_no,generation,host_id,run_id,details)
    SELECT 'work',json_array('host',${MACHINE}),${event},1,${WORK},${now}-${ENDED},${now}-${ENDED},
      'complete',${WORK},${ATTEMPT},1,${MACHINE},'run-'||n||'-'||a,json_object('resultKind',
        'terminal','outcome',CASE WHEN ${DONE} THEN 'completed' ELSE 'failed' END,
        'usage',json_object('modelCalls',10+n%30),'signals',printf('%.*c',800,'x'))
    FROM issues,tries WHERE NOT ${LIVE}`);
  db.run(`${ALL_TRIES}
    INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,started_ms,ended_ms,
      input_tokens,output_tokens,cache_read,cache_write)
    SELECT 'work',json_array('host',${MACHINE}),${event},1,0,'provider-a','model-a',
      ${now}-${ENDED}-${HOUR / 2},${now}-${ENDED},1000+n,100+n,5000+n,200+a
    FROM issues,tries WHERE NOT ${LIVE}`);
  db.run(`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,
      coverage,details)
    SELECT p,'forge-landed','merge-'||pr_number,1,item,closed_ms,closed_ms,'complete','{}'
    FROM source_item WHERE p='${REPO}' AND source_state='merged'`);
}

/** Add the work of a busy Hub to what the small fixture holds. */
export function seedLiveSize(hub: TestHub, now: number) {
  storeWork(hub, (db) => {
    // A separate connection seeds these rows. Leave the checkpoint to the hub.
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.transaction(() => {
      seedItems(db, now);
      seedAttempts(db, now);
      seedReports(db, now);
    })();
  });
}
