// Scope: a Hub with issues, pull requests, holds and handovers in its store,
// and a way to damage one record of it, for the tests of damaged records.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import type { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

export const NOW = 1_900_000_000_000;
const HOST = "d".repeat(32);
export const SEEN = { repositoryId: "1001", repoId: "sample/widgets" };
export const HIDDEN = { repositoryId: "1002", repoId: "sample/secrets" };
export const BROKEN = '{"startedAtMs":17 marked-content';
export const UNREADABLE = "Jig can't read a stored record of this item.";

export const access = {
  instanceId: "sample",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  scopeDigest: "a".repeat(64),
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  repositories: [SEEN.repoId],
  capabilities: ["work.read"],
  fleetScope: "none",
  visibleHostIds: [],
  teamIds: [],
} as unknown as ViewerAccess;

export const idOf = (n: number, { repositoryId } = SEEN) =>
  `issue:github.com:${repositoryId}:${n}`;
export const pullOf = (n: number) =>
  `pull:github.com:${SEEN.repositoryId}:${n}`;

type Fixture = ReturnType<typeof recoveryFixture>;

/** Issues whose two attempts each have a launch and a usage report. */
export function seed(
  { db }: Fixture,
  numbers: readonly number[],
  repository = SEEN,
) {
  for (const n of numbers) {
    const id = idOf(n, repository);
    db.query(
      `INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,evidence_rev,title,presence,priority)
        VALUES ('tracker:github.com',?,'issue','open',?,?,'{}',?,?,'{}',?)`,
    ).run(
      `["${repository.repositoryId}","${n}"]`,
      repository.repositoryId,
      String(n),
      n,
      `Item ${n}`,
      n % 3,
    );
    db.query("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')").run(
      id,
      id,
    );
    for (const no of [1, 2]) {
      db.query(
        "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,'claimed',?,'{}')",
      ).run(`offer-${id}-${no}`, HOST, id, NOW - 1);
      db.query(
        "INSERT INTO attempt VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,'failed',?)",
      ).run(id, no, HOST, `lease-${id}-${no}`, NOW - 1, NOW - 9_000 + n + no);
      db.query(
        "INSERT INTO effect VALUES ('work',?,?,?,?,'launch','{\"model\":\"m\"}','digest',1,'settled',?,?)",
      ).run(
        `launch-${id}-${no}`,
        id,
        no,
        `${repository.repositoryId}${n}${no}`.padStart(32, "0"),
        JSON.stringify({ startedAtMs: NOW - 8_000 }),
        NOW - 8_500,
      );
      db.query(
        `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,work_id,attempt_no,host_id,details)
          VALUES ('work','host',?,1,?,?,'complete',?,?,?,'{"usage":{}}')`,
      ).run(`["result","${id}",${no}]`, id, NOW - 7_000, id, no, HOST);
    }
  }
}

export function seedPull(
  { db }: Fixture,
  n: number,
  opener?: string,
  { repositoryId, repoId } = SEEN,
) {
  db.query(
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,title,presence)
      VALUES (?,?,'pull','open',?,?,'{}',1,?,'{}')`,
  ).run(
    `repo:["github.com","${repositoryId}"]`,
    `["pull",${n}]`,
    repositoryId,
    n,
    `Pull ${n}`,
  );
  if (!opener) return;
  db.query(
    "INSERT INTO effect VALUES ('work',?,?,2,?,'forge.write',?,'digest',1,'confirmed-applied',?,?)",
  ).run(
    `open-${n}`,
    opener,
    `9${n}`.padStart(32, "0"),
    JSON.stringify({
      action: "pr-open",
      repo: repoId,
      branch: `jig/${n}`,
    }),
    JSON.stringify({ appliedProof: { forgeRecordId: String(n) } }),
    NOW - 6_000,
  );
}

/** An offer as the Hub writes it, as far as a page reads one. Each attempt took
 * the one of its number. */
export function seedOffers({ db }: Fixture) {
  db.exec(`INSERT INTO attempt_recovery SELECT 'work',work_id,attempt_no,
    'offer-'||work_id||'-'||attempt_no,1 FROM attempt`);
}

/** A repository that the Hub reads pull requests of. Only for a Hub that is
 * open: one that opens wants to know it from its recovery log. */
export const seedForge = ({ db }: Fixture, { repositoryId } = SEEN) =>
  db
    .query("INSERT INTO partition_head VALUES (?,'repo',0,NULL,NULL)")
    .run(`repo:["github.com","${repositoryId}"]`);

/** An issue of another tracker whose second attempt opened a pull request. Only
 * the offer says in which repository. */
export function seedTracked(
  { db }: Fixture,
  n: number,
  { repositoryId, repoId } = SEEN,
) {
  const id = `issue:linear.example:team:${n}`;
  const forge = `["github.com","${repositoryId}"]`;
  db.query(
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,evidence_rev,title,presence)
      VALUES ('tracker:linear.example',?,'issue','open',?,?,'{}',1,?,'{}')`,
  ).run(`["team","${n}"]`, repositoryId, `T-${n}`, `Tracked ${n}`);
  db.query(
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,title,presence)
      VALUES (?,?,'pull','open',?,?,'{}',1,?,'{}')`,
  ).run(`repo:${forge}`, `["pull",${n}]`, repositoryId, n, `Pull ${n}`);
  const branch = { kind: "branch", id: `["github.com","${repositoryId}","b"]` };
  const target = ["tracker:linear.example", `["team","${n}"]`];
  seedAttempt(db, id, { targets: [branch] }, JSON.stringify(target));
  db.query(
    "INSERT INTO effect VALUES ('work',?,?,2,?,'forge.write',?,'digest',1,'confirmed-applied',?,?)",
  ).run(
    `open-${id}`,
    id,
    `8${n}`.padStart(32, "0"),
    JSON.stringify({ action: "pr-open", repo: repoId, branch: "b" }),
    JSON.stringify({ appliedProof: { forgeRecordId: String(n) } }),
    NOW - 6_000,
  );
  return id;
}

/** A merged pull request that an attempt on this issue opened, and the one
 * finished follow-up of its merge. */
export function seedMerged(
  { db }: Fixture,
  n: number,
  opener: string,
  { repositoryId, repoId } = SEEN,
) {
  const id = `pull:github.com:${repositoryId}:${n}`;
  const p = `repo:["github.com","${repositoryId}"]`;
  const item = `["pull",${n}]`;
  db.query(
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,title,presence,closed_ms)
      VALUES (?,?,'pull','merged',?,?,'{}',1,?,'{}',?)`,
  ).run(p, item, repositoryId, n, `Pull ${n}`, NOW - 5_000);
  db.query(
    "INSERT INTO event_record VALUES (?,'pull-settlement',?,1,?,?,?)",
  ).run(
    p,
    item,
    item,
    NOW - 5_000,
    JSON.stringify({ version: 1, outcome: "merged", mergeSha: "c".repeat(40) }),
  );
  db.query(
    "INSERT INTO effect VALUES ('work',?,?,2,?,'forge.write',?,'digest',1,'confirmed-applied',?,?)",
  ).run(
    `open-${id}`,
    opener,
    `7${n}`.padStart(32, "0"),
    JSON.stringify({ action: "pr-open", repo: repoId, branch: "b" }),
    JSON.stringify({ appliedProof: { forgeRecordId: String(n) } }),
    NOW - 6_000,
  );
  seedAttempt(db, id, { followup: { mergeSha: "c".repeat(40) } });
  return id;
}

/** Work whose only attempt, the second, is completed. */
function seedAttempt(
  db: Fixture["db"],
  id: string,
  payload: object,
  target = id,
) {
  db.query("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')").run(
    id,
    target,
  );
  db.query(
    "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,'claimed',?,?)",
  ).run(`offer-${id}-2`, HOST, id, NOW - 1, JSON.stringify(payload));
  db.query(
    "INSERT INTO attempt VALUES ('work',?,2,?,'boot',1,?,?,NULL,NULL,'completed',?)",
  ).run(id, HOST, `lease-${id}`, NOW - 1, NOW - 8_000);
}

/** The outcome of this launch is unknown, so its host has to say it. */
export function escalate({ db }: Fixture, id: string) {
  const reservation = `launch-${id}-2`;
  db.query("UPDATE effect SET status='escalated' WHERE reservation=?").run(
    reservation,
  );
  db.query(
    "INSERT INTO effect_recovery(p,reservation,evidence_rev,evidence_deadline_ms) VALUES ('work',?,1,?)",
  ).run(reservation, NOW);
}

export const launch = (column: string, no: number) => (id: string) =>
  [
    `UPDATE effect SET ${column}=? WHERE work_id=? AND attempt_no=${no} AND effect_kind='launch'`,
    id,
  ] as const;
export const report = (id: string) =>
  [
    "UPDATE observation SET details=? WHERE work_id=? AND attempt_no=2 AND source='host'",
    id,
  ] as const;
export const opening = (column: string) => (id: string) =>
  [
    `UPDATE effect SET ${column}=? WHERE work_id=? AND effect_kind='forge.write'`,
    id,
  ] as const;
export const proposal = (no: number) => (id: string) =>
  [
    `UPDATE attempt SET proposal=? WHERE work_id=? AND attempt_no=${no}`,
    id,
  ] as const;
export const offer = (id: string) =>
  [
    "UPDATE offer SET payload=? WHERE work_id=? AND offer_id LIKE '%-2'",
    id,
  ] as const;
export const change = (id: string) =>
  [
    "UPDATE event_record SET body=? WHERE family='trusted-confirmation' AND entity=? AND revision=1",
    JSON.stringify(id.split(":").slice(2)),
  ] as const;
export const takeover = (id: string) =>
  [
    "UPDATE event_record SET body=? WHERE family='pull-takeover' AND entity=?",
    `["pull",${id.split(":").at(-1)}]`,
  ] as const;
export const presence = (id: string) =>
  [
    "UPDATE source_item SET presence=? WHERE p='tracker:github.com' AND item=?",
    JSON.stringify(id.split(":").slice(2)),
  ] as const;

export type Damage = (id: string) => readonly [string, string];

/** Overwrite one stored record. The old text comes back, to put it right. */
export function damage(
  { db }: Fixture,
  id: string,
  kind: Damage,
  text: string | null = BROKEN,
): string | null {
  const [update, key] = kind(id);
  const [, table, column, where] =
    /^UPDATE (\w+) SET (\w+)=\? (WHERE .*)$/s.exec(update) ?? [];
  const was = db
    .query<{ was: string | null }, [string]>(
      `SELECT ${column} AS was FROM ${table} ${where}`,
    )
    .get(key);
  expect(db.query(update).run(text, key).changes).toBe(1);
  return was?.was ?? null;
}

export function reads(
  hub: RecoveredHubStorage,
  readViewer = hub.readViewer,
  signal = new AbortController().signal,
) {
  const options = {
    storage: { ...hub, readViewer },
    repositories: [SEEN, HIDDEN],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: () => NOW,
  };
  const list = createRecoveredWorkList(options);
  const feed = createRecoveredFeed(options);
  return {
    async list(query: Parameters<typeof list>[0] = {}, reader = access) {
      const found = await list.inSlices(query, reader, readViewer, signal);
      assert(found.ok && found.value.page.ok, "the list was refused");
      return found.value.page.value;
    },
    async page(activeWork = false, reader = access) {
      const isHealthRead = reader.capabilities.includes("health.read");
      const found = await feed.snapshotInSlices(
        {
          views: [
            "work",
            "merge",
            "inbox",
            ...(isHealthRead ? (["health"] as const) : []),
          ],
        },
        reader,
        false,
        signal,
        async () => reader,
        activeWork,
      );
      assert(found.ok, "the page was refused");
      const { rows: items, inbox, health } = found.value;
      return { items, inbox, health };
    },
  };
}

export const everyone: Parameters<ReturnType<typeof reads>["list"]>[0] = {
  sort: [{ field: "priority", direction: "asc" }],
};

/** Six issues that run, with holds, changes of the source and pull requests:
 * 71 and 72 were opened by issues 1 and 2, and 73 was handed over for 3. The
 * seventh waits at the first place of the queue. */
export function seedAll(f: Fixture) {
  const numbers = [1, 2, 3, 4, 5, 6];
  seed(f, [...numbers, 7]);
  f.db
    .query(
      "UPDATE attempt SET terminal=NULL,expires_ms=? WHERE attempt_no=2 AND work_id<>?",
    )
    .run(NOW + 60_000, idOf(7));
  f.db
    .query(
      "UPDATE work_order SET eligibility='{\"pickupPosition\":1}' WHERE work_id=?",
    )
    .run(idOf(7));
  seedPull(f, 71, idOf(1));
  seedPull(f, 72, idOf(2));
  seedPull(f, 73);
  for (const n of numbers)
    f.db
      .query(
        "INSERT INTO event_record VALUES ('tracker:github.com','trusted-confirmation',?,1,'b',?,?)",
      )
      .run(
        `["${SEEN.repositoryId}","${n}"]`,
        NOW - 1_000 + n,
        JSON.stringify({ sourceUpdatedAtMs: NOW - 1_000 + n }),
      );
  for (const n of [2, 4])
    f.db
      .query(
        "INSERT INTO control_request VALUES ('work',?,?,'hold','person',1,'{\"args\":{}}',NULL)",
      )
      .run(`hold-${n}`, idOf(n));
  f.db
    .query(
      "INSERT INTO event_record VALUES (?,'pull-takeover','[\"pull\",73]',1,?,?,?)",
    )
    .run(
      `repo:["github.com","${SEEN.repositoryId}"]`,
      idOf(3),
      NOW - 5_000,
      JSON.stringify({
        version: 1,
        repo: SEEN.repoId,
        branch: "person/73",
        baseBranch: "main",
        issue: idOf(3),
        actor: "person",
      }),
    );
}

export type Rows = Awaited<
  ReturnType<ReturnType<typeof reads>["page"]>
>["items"];

const says = ({ reason }: Rows[number]) =>
  reason?.includes(UNREADABLE) ?? false;
export const marked = (rows: Rows) =>
  rows
    .filter(says)
    .map(({ workId }) => workId)
    .sort();
export const ids = (rows: Rows) => rows.map(({ workId }) => workId);
export const others = (rows: Rows, ...hurt: readonly string[]) =>
  rows.filter(({ workId }) => !hurt.includes(workId));
