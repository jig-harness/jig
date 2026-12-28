// Scope: verify that every Hub storage reader outside model comparison and run
// records keeps main's exact answers across the open state, every written
// terminal, and legacy or unknown terminal values.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm/sql";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { dashboardUnfinishedWork } from "../../packages/hub/src/storage/dashboard-attention.ts";
import { feedOperations } from "../../packages/hub/src/storage/feed.ts";
import {
  followupState,
  managedProofs,
  managedPullRoster,
} from "../../packages/hub/src/storage/followup.ts";
import {
  holdsWork,
  LAPSED,
  PUBLISHED,
  resultsOwedByHosts,
} from "../../packages/hub/src/storage/lapse.ts";
import { offerOperations } from "../../packages/hub/src/storage/offers.ts";
import { questionRefusal } from "../../packages/hub/src/storage/questions.ts";
import type { RecoveryMutation } from "../../packages/hub/src/storage/recovered.ts";
import { grantRetrySlot } from "../../packages/hub/src/storage/retry.ts";
import { rolloutOperations } from "../../packages/hub/src/storage/rollout.ts";
import {
  MAY_PROVE_UNSTARTED,
  RELEASED_BEFORE_START,
} from "../../packages/hub/src/storage/unstarted.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { hostPart2 } from "../../packages/protocol/src/contract/definitions/host-2.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import {
  DAY,
  hostSet,
  manifestOf,
  NOW as ROLLOUT_NOW,
  packageSet,
  releaseKey,
  stepsBetween,
  transitionOf,
} from "./rolling-upgrade/files-fixture.ts";

const FORGE = "github.com";
const REPO_ID = "1001";
const REPO_PARTITION = `repo:${JSON.stringify([FORGE, REPO_ID])}`;
const TRACKER_PARTITION = `tracker:${FORGE}`;
const NOW = 1_000_000;
const MERGE_SHA = "a".repeat(40);
const ISSUE_WORK = (n: number) => `issue:${FORGE}:${REPO_ID}:${n}`;
const PULL_WORK = (n: number) => `pull:${FORGE}:${REPO_ID}:${n}`;

interface ReaderAnswers {
  readonly offerNoOpen: string;
  readonly offerWithOpen: string;
  readonly followup1: string | null;
  readonly followup3: string | null;
  readonly followupNoMeta: string | null;
  readonly managedProof: boolean;
  readonly rosterMember3: boolean;
  readonly rosterInbox3: boolean;
  readonly attentionIssue: boolean;
  readonly attentionResting: boolean;
  readonly attentionPull1: boolean;
  readonly inboxDirectFailed3: boolean;
  readonly inboxDirectTaken1: boolean;
  readonly inboxViaRoster3: boolean;
  readonly retryFollowup: string;
  readonly lapseHoldsWork: boolean;
  readonly lapseOwed: boolean;
  readonly questionLimit: boolean;
  readonly unstartedReleased: boolean;
  readonly unstartedMayProve: boolean;
  readonly rolloutCanary: string;
}

const DEFAULT_ENDED: ReaderAnswers = {
  offerNoOpen: "ok",
  offerWithOpen: "already-published",
  followup1: "due",
  followup3: "person",
  followupNoMeta: "due",
  managedProof: true,
  rosterMember3: true,
  rosterInbox3: true,
  attentionIssue: true,
  attentionResting: true,
  attentionPull1: true,
  inboxDirectFailed3: true,
  inboxDirectTaken1: true,
  inboxViaRoster3: true,
  retryFollowup: "ok",
  lapseHoldsWork: true,
  lapseOwed: false,
  questionLimit: false,
  unstartedReleased: false,
  unstartedMayProve: false,
  rolloutCanary: "rollout-refused",
};

const DEFAULT_RELEASED: ReaderAnswers = {
  ...DEFAULT_ENDED,
  questionLimit: true,
  unstartedReleased: true,
  unstartedMayProve: true,
};

const RESTING_RELEASED: ReaderAnswers = {
  ...DEFAULT_RELEASED,
  attentionResting: false,
};

/** Exact 420 answers (20 terminals x 21 fields) recorded by running this
 * matrix on `main` (`552da77cb3`). After #5473 exempted the first cut-off end
 * in a streak, three consecutive `released:lease-lapsed`,
 * `released:host-shutdown`, or launched `released:tracker-rate-limited`
 * follow-up attempts spend two tries and stay `due` without a roster Inbox
 * card; the direct Inbox candidate query still includes lapses and shutdowns
 * and excludes only `released:tracker-rate-limited`. */
const MAIN_ANSWERS: ReadonlyArray<readonly [string | null, ReaderAnswers]> = [
  [
    null,
    {
      offerNoOpen: "already-claimed",
      offerWithOpen: "already-claimed",
      followup1: "working",
      followup3: "working",
      followupNoMeta: "working",
      managedProof: true,
      rosterMember3: true,
      rosterInbox3: false,
      attentionIssue: true,
      attentionResting: true,
      attentionPull1: true,
      inboxDirectFailed3: false,
      inboxDirectTaken1: true,
      inboxViaRoster3: false,
      retryFollowup: "already-claimed",
      lapseHoldsWork: true,
      lapseOwed: true,
      questionLimit: true,
      unstartedReleased: false,
      unstartedMayProve: true,
      rolloutCanary: "rollout-refused",
    },
  ],
  [
    "completed",
    {
      offerNoOpen: "work-completed",
      offerWithOpen: "work-completed",
      followup1: "done",
      followup3: "done",
      followupNoMeta: "due",
      managedProof: false,
      rosterMember3: false,
      rosterInbox3: false,
      attentionIssue: false,
      attentionResting: false,
      attentionPull1: false,
      inboxDirectFailed3: false,
      inboxDirectTaken1: false,
      inboxViaRoster3: false,
      retryFollowup: "already-published",
      lapseHoldsWork: true,
      lapseOwed: false,
      questionLimit: false,
      unstartedReleased: false,
      unstartedMayProve: false,
      rolloutCanary: "ok",
    },
  ],
  ["refused", DEFAULT_ENDED],
  ["failed", DEFAULT_ENDED],
  ["aborted", DEFAULT_ENDED],
  [
    "asked",
    {
      ...DEFAULT_ENDED,
      followup3: "due",
      rosterInbox3: false,
      inboxViaRoster3: false,
      questionLimit: true,
    },
  ],
  [
    PUBLISHED,
    {
      ...DEFAULT_ENDED,
      attentionIssue: false,
      attentionResting: false,
      lapseHoldsWork: false,
    },
  ],
  [
    LAPSED,
    {
      ...DEFAULT_RELEASED,
      followup3: "due",
      rosterInbox3: false,
      inboxViaRoster3: false,
      lapseHoldsWork: false,
    },
  ],
  [
    "released:completed",
    {
      ...DEFAULT_ENDED,
      attentionIssue: false,
      attentionResting: false,
    },
  ],
  ["released:superseded", RESTING_RELEASED],
  ["released:stopped", RESTING_RELEASED],
  [
    "released:host-shutdown",
    {
      ...DEFAULT_RELEASED,
      followup3: "due",
      rosterInbox3: false,
      inboxViaRoster3: false,
    },
  ],
  ["released:refused-before-launch", DEFAULT_RELEASED],
  [
    "released:tracker-rate-limited",
    {
      ...DEFAULT_RELEASED,
      followup3: "due",
      rosterInbox3: false,
      inboxDirectFailed3: false,
      inboxViaRoster3: false,
    },
  ],
  ["released:source-ineligible", DEFAULT_RELEASED],
  ["released:runner-budget-exhausted", DEFAULT_RELEASED],
  ["released:runner-tool-unavailable", DEFAULT_RELEASED],
  ["released:legacy", DEFAULT_RELEASED],
  ["legacy-finished", DEFAULT_ENDED],
  ["future-terminal", DEFAULT_ENDED],
];

const LEGACY_TERMINALS: readonly string[] = [
  "released:legacy",
  "legacy-finished",
  "future-terminal",
];

function allWrittenTerminals(): readonly (string | null)[] {
  const { payload } = hostPart2.leaseReleaseRequest.properties;
  const { oneOf } = payload as unknown as {
    oneOf: { properties: Record<string, { enum?: string[] }> }[];
  };
  const [ofWork] = oneOf.filter(({ properties }) => properties.workId);
  assert(ofWork?.properties.reason?.enum);
  return [
    null,
    ...hostPart2.workResultTerminalPayload.properties.outcome.enum,
    hostPart2.workResultQuestionPayload.properties.outcome.const,
    PUBLISHED,
    LAPSED,
    ...ofWork.properties.reason.enum.map((reason) => `released:${reason}`),
  ];
}

function openTestDb() {
  const f = fixture();
  const { sqlite, db } = connect(f.config);
  db.run(sql`INSERT INTO partition_head(p,kind,applied_seq,op_id,entry_digest) VALUES
    (${TRACKER_PARTITION},'tracker',0,NULL,NULL),
    (${REPO_PARTITION},'repo',0,NULL,NULL)
    ON CONFLICT DO NOTHING`);
  const mutate: RecoveryMutation = async (_p, _l, run) => run(db, "op-1");
  return {
    db,
    mutate,
    [Symbol.dispose]() {
      sqlite.close();
      f[Symbol.dispose]();
    },
  };
}

type TestDb = ReturnType<typeof openTestDb>;

async function withinRollback<T>(
  db: Queries,
  run: () => T | Promise<T>,
): Promise<T> {
  db.run(sql`BEGIN`);
  try {
    return await run();
  } finally {
    db.run(sql`ROLLBACK`);
  }
}

let invSeq = 0;
const nextInv = () => String(++invSeq).padStart(32, "0");

function seedIssue(db: Queries, n: number, remaining: number) {
  const workId = ISSUE_WORK(n);
  const item = JSON.stringify([REPO_ID, String(n)]);
  db.run(sql`INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,pr_number,family_revision,evidence_rev,presence)
    VALUES (${TRACKER_PARTITION},${item},'issue','open',${REPO_ID},${String(n)},NULL,'{}',1,'{}')`);
  db.run(sql`INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
    VALUES ('work',${workId},${workId},1,1,${remaining},'{}')`);
  return workId;
}

function seedAttempt(
  db: Queries,
  workId: string,
  attemptNo: number,
  terminal: string | null,
  options: {
    readonly offerPayload?: Record<string, unknown>;
    readonly launched?: boolean;
    readonly proposal?: string | null;
    readonly hostId?: string;
    readonly grantedMs?: number;
  } = {},
) {
  const hostId = options.hostId ?? "runner-1";
  const grantedMs = options.grantedMs ?? 100;
  const offerId = `offer-${workId}-${attemptNo}`;
  db.run(sql`INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
    VALUES ('work',${offerId},${hostId},'boot',${workId},1,1,'claimed',${NOW + 60_000},
      ${JSON.stringify(options.offerPayload ?? {})})`);
  db.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,proposal,terminal,granted_ms)
    VALUES ('work',${workId},${attemptNo},${hostId},'boot',1,${`lease-${workId}-${attemptNo}`},
      ${NOW + 60_000},${options.proposal ?? null},${terminal},${grantedMs})`);
  db.run(sql`INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev)
    VALUES ('work',${workId},${attemptNo},${offerId},1)`);
  if (options.launched) {
    db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',${`launch-${workId}-${attemptNo}`},${workId},${attemptNo},${nextInv()},
        'launch','{}','digest',${NOW + 60_000},'settled','{}',100)`);
  }
}

function seedOpenedPull(
  db: Queries,
  issueNo: number,
  pullNo: number,
  taken = false,
) {
  const issueId = seedIssue(db, issueNo, 0);
  seedAttempt(db, issueId, 1, "completed");
  const pullId = PULL_WORK(pullNo);
  const item = JSON.stringify(["pull", pullNo]);
  db.run(sql`INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,pr_number,family_revision,evidence_rev,presence)
    VALUES (${REPO_PARTITION},${item},'pull','merged',${REPO_ID},NULL,${pullNo},'{}',1,'{}')`);
  db.run(sql`INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
    VALUES ('work',${pullId},${pullId},1,1,0,'{}')`);
  if (taken) {
    db.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${REPO_PARTITION},'pull-takeover',${item},1,${pullId},100,
        ${JSON.stringify({ version: 1, repo: "example/app", branch: "topic", baseBranch: "main", issue: issueId, actor: "admin" })})`);
  } else {
    db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',${`open-${pullNo}`},${issueId},1,${nextInv()},'forge.write',
        ${JSON.stringify({ action: "pr-open", repo: "example/app" })},'digest',${NOW + 60_000},
        'confirmed-applied',${JSON.stringify({ appliedProof: { forgeRecordId: String(pullNo) } })},120)`);
  }
  db.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES (${REPO_PARTITION},'pull-settlement',${item},1,${item},150,
      ${JSON.stringify({ outcome: "merged", mergeSha: MERGE_SHA, version: 1 })})`);
  return { issueId, pullId };
}

const KEY = releaseKey();
const OLD_PKGS = packageSet("old");
const NEXT_PKGS = packageSet("next");
const STEPS = stepsBetween(OLD_PKGS, NEXT_PKGS, [HUB_SCHEMA_VERSION]);
const TRANSITION = transitionOf(
  manifestOf(OLD_PKGS, 1, HUB_SCHEMA_VERSION),
  manifestOf(NEXT_PKGS, 2, HUB_SCHEMA_VERSION),
  STEPS,
  2,
);
const SIGNED_TRANS = KEY.transition(TRANSITION);
const DISP_STEP_PKGS = hostSet({
  ...OLD_PKGS,
  dispatcher: NEXT_PKGS.dispatcher,
});
const BASE_STEP_PKGS = hostSet(OLD_PKGS);

function seedRolloutHost(
  db: Queries,
  hostId: string,
  pkgs: ReturnType<typeof hostSet>,
  now: number,
) {
  db.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('directory','enrollment',${hostId},1,'1',100,${JSON.stringify({
      version: 1,
      hostId,
      generation: 1,
      credentialId: hostId,
      credentialHash: "h",
      keyFingerprint: "k",
      boot: "boot",
      role: "dispatcher",
      hostKind: "shared",
      ownerEligible: true,
      totalSlots: 1,
      label: hostId,
      scope: { repositories: ["example/app"], queues: [] },
      grantRevision: 1,
      grantExpiresAtMs: now + DAY,
      status: "active",
    })})`);
  db.run(sql`INSERT INTO rollout_inventory(p,host_id,boot,packages,reported_ms)
    VALUES ('directory',${hostId},'boot',${JSON.stringify({
      platform: "linux-x64",
      ...pkgs,
    })},${now})`);
}

async function probeRolloutCanary(
  db: Queries,
  mutate: RecoveryMutation,
  terminal: string | null,
) {
  const t0 = ROLLOUT_NOW;
  const now = t0 + 20 * 60_000;
  seedRolloutHost(db, "canary-host", DISP_STEP_PKGS, now);
  seedRolloutHost(db, "second-host", BASE_STEP_PKGS, now);
  db.run(sql`INSERT INTO rollout_transition(p,transition_id,sequence,body,recorded_ms)
    VALUES ('directory',${TRANSITION.transitionId},${TRANSITION.sequence},${JSON.stringify(SIGNED_TRANS)},${t0})`);
  db.run(sql`INSERT INTO rollout_state(p,singleton,generation,state,transition_id,because,hub_digest,approved_by,approved_until_ms,max_unavailable,revocations_checked_ms,revocations_due_ms,revocation_floor)
    VALUES ('directory',1,1,'active',${TRANSITION.transitionId},NULL,${NEXT_PKGS.hub},'admin',${now + DAY},1,${now},${now + DAY},0)`);
  db.run(sql`INSERT INTO rollout_switch(p,reservation_id,host_id,generation,transition_id,from_step,to_step,status,boot,permission_id,expires_ms,settled_ms)
    VALUES ('directory','res-canary','canary-host',1,${TRANSITION.transitionId},'poller','dispatcher','switched','boot','perm-1',${t0 + 3600_000},${t0})`);
  const workId = seedIssue(db, 90, 0);
  seedAttempt(db, workId, 1, terminal, {
    hostId: "canary-host",
    grantedMs: t0 + 1000,
  });
  const ops = rolloutOperations(
    mutate,
    db,
    () => now,
    () => now,
  );
  const res = await ops.reserveHosts({
    actor: "admin",
    trust: { roots: [KEY.root], revocationMaxAgeMs: DAY },
    toStep: "dispatcher",
    hostIds: ["second-host"],
    reservationId: "res-second",
    announcedPause: false,
  });
  return res.ok ? "ok" : res.code;
}

function probeOffers(
  db: Queries,
  mutate: RecoveryMutation,
  terminal: string | null,
) {
  const offers = offerOperations(
    mutate,
    db,
    () => NOW,
    () => false,
  );
  const i1 = seedIssue(db, 1, 1);
  seedAttempt(db, i1, 1, terminal);
  const r1 = offers.offerObstacle({ workId: i1, target: i1, targets: [] });

  const i2 = seedIssue(db, 2, 1);
  seedAttempt(db, i2, 1, terminal);
  db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work','open-i2',${i2},1,${nextInv()},'forge.write',
      ${JSON.stringify({ action: "pr-open", repo: "example/app" })},'digest',${NOW + 60_000},
      'confirmed-applied',${JSON.stringify({ appliedProof: { forgeRecordId: "200" } })},120)`);
  const r2 = offers.offerObstacle({ workId: i2, target: i2, targets: [] });
  return {
    offerNoOpen: r1.ok ? "ok" : r1.code,
    offerWithOpen: r2.ok ? "ok" : r2.code,
  };
}

function probeFollowupsAndInbox(db: Queries, terminal: string | null) {
  const { issueId: fi1, pullId: fp1 } = seedOpenedPull(db, 10, 10);
  seedAttempt(db, fp1, 1, terminal, {
    offerPayload: {
      followup: { mergeSha: MERGE_SHA, prNumber: 10, issue: fi1 },
    },
    launched: true,
  });
  const followup1 = followupState(db, fp1, NOW)?.kind ?? null;
  const managedProof = managedProofs(db, [REPO_ID]).some(
    (p) => p.item === JSON.stringify(["pull", 10]),
  );
  const retryRes = grantRetrySlot(
    db,
    fp1,
    { attempt: 1 },
    { isPerson: true, nowMs: NOW },
  );

  const { issueId: fi3, pullId: fp3 } = seedOpenedPull(db, 11, 11);
  const fuPayload3 = {
    followup: { mergeSha: MERGE_SHA, prNumber: 11, issue: fi3 },
  };
  const seq =
    terminal === null
      ? ["failed", "failed", null]
      : [terminal, terminal, terminal];
  seq.forEach((t, idx) => {
    seedAttempt(db, fp3, idx + 1, t, {
      offerPayload: fuPayload3,
      launched: true,
    });
  });
  const followup3 = followupState(db, fp3, NOW)?.kind ?? null;
  const roster = managedPullRoster(db, [REPO_ID], NOW);

  const { pullId: fpNoMeta } = seedOpenedPull(db, 12, 12);
  seedAttempt(db, fpNoMeta, 1, terminal, { offerPayload: {}, launched: true });
  const followupNoMeta = followupState(db, fpNoMeta, NOW)?.kind ?? null;

  const { issueId: fiTaken, pullId: fpTaken } = seedOpenedPull(
    db,
    13,
    13,
    true,
  );
  seedAttempt(db, fpTaken, 1, terminal, {
    offerPayload: {
      followup: { mergeSha: MERGE_SHA, prNumber: 13, issue: fiTaken },
    },
    launched: true,
  });

  const feed = feedOperations(db, async (run) => ({
    ok: true,
    changed: true,
    value: run(db),
  }));
  const inboxDirect = new Set(feed.inboxCandidateWorkIds([REPO_ID], NOW));
  const inboxViaRoster = new Set(
    feed.inboxCandidateWorkIds([REPO_ID], NOW, roster.inbox),
  );
  return {
    fp1,
    followup1,
    followup3,
    followupNoMeta,
    managedProof,
    rosterMember3: roster.members.includes(fp3),
    rosterInbox3: roster.inbox.includes(fp3),
    inboxDirectFailed3: inboxDirect.has(fp3),
    inboxDirectTaken1: inboxDirect.has(fpTaken),
    inboxViaRoster3: inboxViaRoster.has(fp3),
    retryFollowup: retryRes.ok ? "ok" : retryRes.code,
  };
}

function probeAttentionLapseQuestionsUnstarted(
  db: Queries,
  fp1: string,
  terminal: string | null,
) {
  const iAtt = seedIssue(db, 20, 0);
  seedAttempt(db, iAtt, 1, terminal);
  const iRest = seedIssue(db, 21, 1);
  seedAttempt(db, iRest, 1, terminal);
  const attention = dashboardUnfinishedWork(db, [REPO_ID], NOW).members;

  const iLapse = seedIssue(db, 30, 0);
  seedAttempt(db, iLapse, 1, terminal, {
    proposal: JSON.stringify({ kind: "patch" }),
  });
  db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work','running-launch',${iLapse},1,${nextInv()},'launch','{}','digest',${NOW + 60_000},'running','{}',100)`);
  const lapseHoldsWork =
    db.all(
      sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${iLapse} AND ${holdsWork}`,
    ).length > 0;
  const lapseOwed =
    db.all(
      sql`SELECT work_id FROM (${resultsOwedByHosts}) WHERE work_id=${iLapse}`,
    ).length > 0;

  const iQ = seedIssue(db, 40, 1);
  const qProp = JSON.stringify({
    question: {
      record: { kind: "question", summary: "q", choices: ["a"] },
      digest: "d",
      askedAtMs: 100,
    },
  });
  seedAttempt(db, iQ, 1, "asked", { proposal: qProp });
  seedAttempt(db, iQ, 2, "asked", { proposal: qProp });
  seedAttempt(db, iQ, 3, "asked", { proposal: qProp });
  seedAttempt(
    db,
    iQ,
    4,
    terminal,
    terminal === "asked" ? { proposal: qProp } : {},
  );
  const questionLimit =
    questionRefusal(db, { workId: iQ, attempt: 5 }, "runner-1", [
      "runner-1",
    ]) !== undefined;

  const iUnst = seedIssue(db, 50, 0);
  seedAttempt(db, iUnst, 1, terminal);
  const [uRow] = db.all<{ rel: bigint; may: bigint }>(
    sql`SELECT (${RELEASED_BEFORE_START}) AS rel, (${MAY_PROVE_UNSTARTED}) AS may
      FROM attempt AS a WHERE a.p='work' AND a.work_id=${iUnst}`,
  );
  return {
    attentionIssue: attention.has(iAtt),
    attentionResting: attention.has(iRest),
    attentionPull1: attention.has(fp1),
    lapseHoldsWork,
    lapseOwed,
    questionLimit,
    unstartedReleased: Boolean(Number(uRow?.rel)),
    unstartedMayProve: Boolean(Number(uRow?.may)),
  };
}

async function probeTerminal(
  env: TestDb,
  terminal: string | null,
): Promise<ReaderAnswers> {
  const core = await withinRollback(env.db, () => {
    const offers = probeOffers(env.db, env.mutate, terminal);
    const { fp1, ...followups } = probeFollowupsAndInbox(env.db, terminal);
    const direct = probeAttentionLapseQuestionsUnstarted(env.db, fp1, terminal);
    return { ...offers, ...followups, ...direct };
  });
  const rolloutCanary = await withinRollback(env.db, () =>
    probeRolloutCanary(env.db, env.mutate, terminal),
  );
  return { ...core, rolloutCanary };
}

test("every other Hub storage reader matches main across all written and legacy terminals", async () => {
  expect(MAIN_ANSWERS.map(([terminal]) => terminal)).toEqual([
    ...allWrittenTerminals(),
    ...LEGACY_TERMINALS,
  ]);
  using env = openTestDb();
  for (const [terminal, expected] of MAIN_ANSWERS) {
    const key = terminal ?? "<open>";
    expect({ [key]: await probeTerminal(env, terminal) }).toEqual({
      [key]: expected,
    });
  }
});
