// Schema-driven Step 14 CHECK constraint derivation and chapter refusal cases.
import { strict as assert } from "node:assert";
import { migrations } from "../../packages/hub/src/storage/schema.ts";

/** Message shown when Step 14's CHECK constraints differ from the expected list. */
export const STEP14_CHECKS_MISMATCH_MESSAGE =
  "Step 14 CHECK constraints differ from EXPECTED_STEP14_CHECKS in tools/packages/hub-topics-checks.ts: revert any unintended change to migrations[13], or update EXPECTED_STEP14_CHECKS (and VALID_CHECK_BASE_ROWS / deriveStep14CheckViolations if needed) when intentionally changing a Step 14 CHECK.";

/** Complete list of CHECK constraints expected in Step 14 (`migrations[13]`),
 * held in the test so removing, weakening or adding any CHECK fails both ways. */
export const EXPECTED_STEP14_CHECKS: readonly (readonly [string, string])[] = [
  ["topic", "p='work'"],
  ["topic", "state IN ('active','archived','frozen','deleted')"],
  ["topic", "chat IN ('off','notice','full')"],
  ["topic", "audience_rev>0"],
  ["topic", "seq>0"],
  ["topic", "last_decision>=0"],
  ["topic", "last_task>=0"],
  ["topic", "text_rev>0"],
  ["topic_member", "role IN ('owner','may-lead','member','asked')"],
  ["topic_lead", "term>0"],
  ["topic_lead", "seen_seq>=0"],
  [
    "topic_lead",
    "ended_why IN ('handed-over','taken-over','released','removed','frozen')",
  ],
  ["topic_lead", "(ended_ms IS NULL)=(ended_why IS NULL)"],
  ["ask", "kind IN ('decision','task')"],
  ["ask", "number>0"],
  ["ask", "revision>0"],
  [
    "ask",
    "state IN ('open','answered','checking','done','replaced','withdrawn','expired')",
  ],
  ["ask", "policy IN ('ordinary','protected')"],
  ["ask", "device IN ('phone','computer','unstated')"],
  ["ask", "stopped IN (0,1)"],
  ["ask", "answer_no>=0"],
  ["ask", "(closed_ms IS NULL)=(state IN ('open','checking'))"],
  [
    "ask",
    "kind='task' OR CASE state WHEN 'answered' THEN answer_no>0 WHEN 'withdrawn' THEN answer_no=0 ELSE TRUE END",
  ],
  [
    "ask",
    "CASE kind WHEN 'task' THEN state NOT IN ('answered','replaced') ELSE state NOT IN ('checking','done') END",
  ],
  ["ask_revision", "revision>0"],
  ["ask_answer", "answer_no>0"],
  ["ask_answer", "how IN ('browser','chat','reported','machine')"],
  ["ask_answer", "outcome IN ('confirmed','not-done','on-word')"],
  ["ask_answer", "(how='reported')=(reporter IS NOT NULL)"],
  ["ask_link", "relation IN ('blocks','replaces','affects')"],
  ["ask_link", "closes IN (0,1)"],
  ["ask_link", "ask_id<>peer_id"],
  ["ask_link", "relation='affects' OR option_id=''"],
  ["ask_cause", "cause IN ('answer','merged','closed')"],
  ["subject_link", "role IN ('about','holds-up')"],
  ["subject_link", "ends_on IN ('merged','closed')"],
  ["shelf_item", "p='work'"],
  ["shelf_item", "latest>0"],
  ["shelf_banned", "p='work'"],
  ["shelf_version", "version>0"],
  ["shelf_version", "media IN ('page','picture','pdf','video','folder')"],
  ["shelf_version", "finding IN (0,1)"],
  ["shelf_version", "removed_why IN ('expired','deleted','erased','secret')"],
  ["shelf_version", "(removed_ms IS NULL)=(removed_why IS NULL)"],
  ["shelf_version", "kept_by IS NULL OR expires_ms IS NULL"],
  ["topic_shelf", "from_version>0"],
  ["topic_shelf", "pinned IN (0,1)"],
  ["entry_comment", "to_agent IN (0,1)"],
  ["topics_used", "singleton=1"],
];

/** Non-CHECK chapter refusals (partial unique indexes and composite foreign
 * keys). CHECK constraints are derived mechanically from Step 14 SQL below. */
export const CHAPTER_REFUSALS: readonly {
  readonly label: string;
  readonly sql: string;
  readonly pgCode: "23505" | "23503";
}[] = [
  {
    label: "a second owner in one topic",
    sql: `INSERT INTO topic_member VALUES ('work','u-second','t1','owner')`,
    pgCode: "23505",
  },
  {
    label: "a second open lead in one topic",
    sql: `INSERT INTO topic_lead VALUES ('work','t1',2,'u-owner','s2','kd2',0,101,NULL,NULL)`,
    pgCode: "23505",
  },
  {
    label: "a second D41 in one topic",
    sql: `INSERT INTO ask VALUES ('work','a-dup','t1','decision',41,1,'cdx','open','ordinary',NULL,'b1','phone','u-owner',0,1,0,105,NULL,NULL,NULL)`,
    pgCode: "23505",
  },
  {
    label: "a link into another topic (peer in t2)",
    sql: `INSERT INTO ask_link VALUES ('work','t1','a1','blocks','a-other','',0)`,
    pgCode: "23503",
  },
  {
    label: "a link into another topic (source in t2)",
    sql: `INSERT INTO ask_link VALUES ('work','t1','a-other','blocks','a1','',0)`,
    pgCode: "23503",
  },
  {
    label: "an answer to a wording that was never asked",
    sql: `INSERT INTO ask_answer VALUES ('work','a1',1,99,'cd1','opt1','u-owner',NULL,'browser',NULL,110,NULL,NULL)`,
    pgCode: "23503",
  },
  {
    label: "an answer with another digest than its wording's",
    sql: `INSERT INTO ask_answer VALUES ('work','a1',1,1,'wrong-digest','opt1','u-owner',NULL,'browser',NULL,110,NULL,NULL)`,
    pgCode: "23503",
  },
];

export type RowRecord = Readonly<Record<string, string | number | null>>;

/** One valid template row per Step 14 table with a CHECK, verified inside a
 * rolled-back savepoint so each derived violation isolates its own CHECK. */
export const VALID_CHECK_BASE_ROWS: Readonly<Record<string, RowRecord>> = {
  topic: {
    p: "work",
    topic_id: "t-chk",
    state: "active",
    chat: "off",
    audience_rev: 1,
    seq: 1,
    last_decision: 0,
    last_task: 0,
    text_rev: 1,
    text_digest: "td",
    changed_ms: 100,
    ends_ms: null,
  },
  topic_member: {
    p: "work",
    principal: "u-chk",
    topic_id: "t1",
    role: "member",
  },
  topic_lead: {
    p: "work",
    topic_id: "t1",
    term: 9,
    principal: "u-owner",
    session_id: "s-chk",
    key_digest: "kd-chk",
    seen_seq: 0,
    taken_ms: 101,
    ended_ms: 102,
    ended_why: "released",
  },
  ask: {
    p: "work",
    ask_id: "a-chk",
    topic_id: "t1",
    kind: "decision",
    number: 99,
    revision: 1,
    content_digest: "cd-chk",
    state: "expired",
    policy: "ordinary",
    recommended: null,
    batch_id: "b1",
    device: "phone",
    assignee: "u-owner",
    stopped: 0,
    term: 1,
    answer_no: 0,
    asked_ms: 105,
    due_ms: null,
    expires_ms: null,
    closed_ms: 106,
  },
  ask_revision: {
    p: "work",
    ask_id: "a1",
    revision: 9,
    content_digest: "cd-chk",
    text_object: "obj-chk",
    asked_ms: 105,
  },
  ask_answer: {
    p: "work",
    ask_id: "a1",
    answer_no: 9,
    revision: 1,
    content_digest: "cd1",
    option_id: "opt1",
    actor: "u-owner",
    reporter: null,
    how: "browser",
    text_digest: null,
    recorded_ms: 110,
    outcome: null,
    checked_ms: null,
  },
  ask_link: {
    p: "work",
    topic_id: "t1",
    ask_id: "a1",
    relation: "blocks",
    peer_id: "a2",
    option_id: "",
    closes: 0,
  },
  ask_cause: {
    p: "work",
    ask_id: "a1",
    cause: "answer",
    source: "a2",
    cause_no: 1,
    applied_ms: 110,
    ended_ms: null,
  },
  subject_link: {
    p: "work",
    topic_id: "t1",
    entry_id: "a1",
    source_p: "repo:r1",
    item: "pr:9",
    role: "about",
    ends_on: null,
  },
  shelf_item: {
    p: "work",
    shelf_id: "sh-chk",
    owner: "u-owner",
    name_digest: "nd-chk",
    series_digest: null,
    latest: 1,
  },
  shelf_banned: {
    p: "work",
    file_digest: "fd-chk",
    banned_ms: 100,
  },
  shelf_version: {
    p: "work",
    shelf_id: "sh1",
    version: 9,
    media: "page",
    manifest_digest: "m-chk",
    still_digest: null,
    bytes: 64,
    text_digest: "tx-chk",
    session_id: null,
    cleared_by: null,
    finding: 0,
    made_ms: 101,
    kept_by: null,
    expires_ms: null,
    removed_ms: 200,
    removed_why: "expired",
  },
  topic_shelf: {
    p: "work",
    topic_id: "t1",
    shelf_id: "sh1",
    from_version: 1,
    pinned: 0,
    changed_ms: 100,
  },
  entry_comment: {
    p: "work",
    comment_id: "ec-chk",
    topic_id: "t1",
    entry_id: "a1",
    entry_version: null,
    author: "u-owner",
    session_id: null,
    to_agent: 0,
    text_rev: 1,
    text_digest: "cd-chk",
    created_ms: 100,
    removed_ms: null,
  },
  topics_used: {
    singleton: 1,
    first_ms: 100,
  },
};

const MULTI_COLUMN_CHECK_MUTATIONS: Readonly<
  Record<string, readonly { readonly why: string; readonly patch: RowRecord }[]>
> = {
  "topic_lead:(ended_ms IS NULL)=(ended_why IS NULL)": [
    {
      why: "ended_ms without ended_why",
      patch: { ended_ms: 102, ended_why: null },
    },
    {
      why: "ended_why without ended_ms",
      patch: { ended_ms: null, ended_why: "released" },
    },
  ],
  "ask:(closed_ms IS NULL)=(state IN ('open','checking'))": [
    {
      why: "open ask with closed_ms",
      patch: { state: "open", closed_ms: 106 },
    },
    {
      why: "closed ask without closed_ms",
      patch: { state: "answered", answer_no: 1, closed_ms: null },
    },
  ],
  "ask:kind='task' OR CASE state WHEN 'answered' THEN answer_no>0 WHEN 'withdrawn' THEN answer_no=0 ELSE TRUE END":
    [
      {
        why: "answered question withdrawn",
        patch: { state: "withdrawn", answer_no: 1, closed_ms: 106 },
      },
      {
        why: "answered decision with answer_no=0",
        patch: { state: "answered", answer_no: 0, closed_ms: 106 },
      },
    ],
  "ask:CASE kind WHEN 'task' THEN state NOT IN ('answered','replaced') ELSE state NOT IN ('checking','done') END":
    [
      {
        why: "task with state answered",
        patch: {
          kind: "task",
          state: "answered",
          answer_no: 1,
          closed_ms: 106,
        },
      },
      {
        why: "task with state replaced",
        patch: {
          kind: "task",
          state: "replaced",
          answer_no: 0,
          closed_ms: 106,
        },
      },
      {
        why: "decision with state checking",
        patch: { kind: "decision", state: "checking", closed_ms: null },
      },
      {
        why: "decision with state done",
        patch: {
          kind: "decision",
          state: "done",
          answer_no: 1,
          closed_ms: 106,
        },
      },
    ],
  "ask_answer:(how='reported')=(reporter IS NOT NULL)": [
    {
      why: "reported without reporter",
      patch: { how: "reported", reporter: null },
    },
    { why: "browser with reporter", patch: { how: "browser", reporter: "s1" } },
  ],
  "ask_link:ask_id<>peer_id": [{ why: "self-link", patch: { peer_id: "a1" } }],
  "ask_link:relation='affects' OR option_id=''": [
    {
      why: "blocks naming option",
      patch: { relation: "blocks", option_id: "opt1" },
    },
    {
      why: "replaces naming option",
      patch: { relation: "replaces", option_id: "opt1" },
    },
  ],
  "shelf_version:(removed_ms IS NULL)=(removed_why IS NULL)": [
    {
      why: "removed_ms without removed_why",
      patch: { removed_ms: 200, removed_why: null },
    },
    {
      why: "removed_why without removed_ms",
      patch: { removed_ms: null, removed_why: "expired" },
    },
  ],
  "shelf_version:kept_by IS NULL OR expires_ms IS NULL": [
    {
      why: "kept and expiring",
      patch: { kept_by: "u-owner", expires_ms: 999 },
    },
  ],
};

function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildInsert(table: string, row: RowRecord): string {
  const cols = Object.keys(row);
  const vals = cols.map((c) => sqlLiteral(row[c] ?? null));
  return `INSERT INTO "${table}" (${cols.join(",")}) VALUES (${vals.join(",")})`;
}

function closingParen(text: string, openAt: number): number {
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return text.length;
}

function tableChecks(
  table: string,
  body: string,
): { table: string; expr: string }[] {
  const out: { table: string; expr: string }[] = [];
  for (
    let idx = body.indexOf("CHECK(");
    idx >= 0;
    idx = body.indexOf("CHECK(", idx)
  ) {
    const end = closingParen(body, idx + 5);
    const expr = body
      .slice(idx + 6, end)
      .replace(/\s+/g, " ")
      .trim();
    out.push({ table, expr });
    idx = end + 1;
  }
  return out;
}

/** Extract every CHECK(...) expression directly from Step 14 CREATE TABLE SQL. */
function extractChecksFromStepSql(
  stepSql: string,
): { table: string; expr: string }[] {
  const tableRe = /CREATE TABLE (\w+)\s*\(([\s\S]*?)\);/g;
  return [...stepSql.matchAll(tableRe)].flatMap((match) =>
    tableChecks(match[1] ?? "", match[2] ?? ""),
  );
}

function singleColumnMutation(expr: string): RowRecord | undefined {
  const eqStr = /^(\w+)='([^']+)'$/.exec(expr);
  if (eqStr?.[1]) return { [eqStr[1]]: `${eqStr[2]}-bad` };
  const eqNum = /^(\w+)=(\d+)$/.exec(expr);
  if (eqNum?.[1]) return { [eqNum[1]]: Number(eqNum[2]) + 1 };
  const gt0 = /^(\w+)>0$/.exec(expr);
  if (gt0?.[1]) return { [gt0[1]]: 0 };
  const ge0 = /^(\w+)>=0$/.exec(expr);
  if (ge0?.[1]) return { [ge0[1]]: -1 };
  const inList = /^(\w+) IN \(([^)]+)\)$/.exec(expr);
  if (inList?.[1] && inList[2]) {
    const numeric = /^\d+(,\d+)*$/.test(inList[2].replace(/\s+/g, ""));
    return { [inList[1]]: numeric ? 2 : "invalid-enum" };
  }
  return undefined;
}

/** Derive a violating INSERT for every CHECK constraint in Step 14 directly
 * from `migrations[13]`, asserting that no schema CHECK goes unhandled. */
export function deriveStep14CheckViolations(stepSql = migrations[13] ?? ""): {
  readonly actualChecks: readonly (readonly [string, string])[];
  readonly cases: readonly { readonly label: string; readonly sql: string }[];
} {
  const checks = extractChecksFromStepSql(stepSql);
  const seenMulti = new Set<string>();
  const cases: { label: string; sql: string }[] = [];

  for (const { table, expr } of checks) {
    const base = VALID_CHECK_BASE_ROWS[table];
    assert.ok(base, `missing VALID_CHECK_BASE_ROWS for ${table}`);
    const simple = singleColumnMutation(expr);
    if (simple) {
      cases.push({
        label: `${table} CHECK(${expr})`,
        sql: buildInsert(table, { ...base, ...simple }),
      });
      continue;
    }
    const key = `${table}:${expr}`;
    const patches = MULTI_COLUMN_CHECK_MUTATIONS[key];
    assert.ok(patches?.length, `unhandled Step 14 CHECK constraint: ${key}`);
    seenMulti.add(key);
    for (const { why, patch } of patches) {
      cases.push({
        label: `${table} CHECK(${expr}) [${why}]`,
        sql: buildInsert(table, { ...base, ...patch }),
      });
    }
  }

  for (const key of Object.keys(MULTI_COLUMN_CHECK_MUTATIONS)) {
    assert.ok(
      seenMulti.has(key),
      `unused MULTI_COLUMN_CHECK_MUTATIONS entry: ${key}`,
    );
  }
  return {
    actualChecks: checks.map(({ table, expr }) => [table, expr] as const),
    cases,
  };
}
