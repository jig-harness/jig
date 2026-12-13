import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { BASE_SHA, HEAD_SHA, SLUG, world } from "./fixtures.ts";

const journal = resolve(import.meta.dir, "../lib/merge-journal.ts");
const log = resolve(import.meta.dir, "../lib/log.ts");
const state = resolve(import.meta.dir, "../lib/state.ts");
const pause = resolve(import.meta.dir, "../lib/merge-pause.ts");
const comments = resolve(import.meta.dir, "../lib/tick-comments.ts");
const BASE = { name: "main", head: BASE_SHA };
const ADMITTED = {
  head: HEAD_SHA,
  className: "routine",
  method: "squash",
  checks: ["gates"],
  certificate: { head: HEAD_SHA, at: "2026-12-01T10:00:00Z" },
};

function entry(w: ReturnType<typeof world>, body: string): string {
  const path = join(w.dir, "merge-journal-entry.ts");
  writeFileSync(
    path,
    `
import { armMergeVerification, pendingMergeVerification, previouslyAttempted, recordMergeMismatch, recordMergeRefusal, settleMergeJournal } from ${JSON.stringify(journal)};
import { rowsFor } from ${JSON.stringify(log)};
import { recoverMergeVerification } from ${JSON.stringify(pause)};
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stateDb } from ${JSON.stringify(state)};
const recordLegacyIntent = (...args) => {
  const intent = armMergeVerification(...args);
  stateDb().query("DELETE FROM pickup_reads WHERE key = 'delegated-merge-verification'").run();
  return intent;
};
import { tickComments } from ${JSON.stringify(comments)};
const repo = ${JSON.stringify(SLUG)};
const head = ${JSON.stringify(HEAD_SHA)};
const base = ${JSON.stringify(BASE)};
const admitted = ${JSON.stringify(ADMITTED)};
const listed = () => tickComments({ list: async () => ({ ok: true, value: [
  { user: { login: "dispatcher" }, body: "<!-- jig-delegated-merge:" + head + " -->" },
] }) });
const io = () => ({ comments: listed(), login: "dispatcher",
  bound: { deadline: Date.now() + 30_000, signal: AbortSignal.timeout(30_000) },
  unread: (_pr, reason) => console.error(reason) });
const events = async (pr) => {
  const rows = rowsFor(repo, "PR #" + pr);
  if (!rows.ok) process.exit(1);
  return rows.value.map(row => row.event);
};
${body}
`,
  );
  return path;
}

function outcome(pr: number, value: unknown): Record<number, unknown> {
  return { [pr]: value };
}

const merged = (base = "main") => ({
  state: "closed",
  merged: true,
  head: { sha: HEAD_SHA },
  base: { ref: base },
  merged_by: { login: "review-merger[bot]" },
});

test("an older unanswered merge does not starve a later lost success response", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(outcome(110, merged())),
    );
    const script = entry(
      w,
      `
if (process.argv[2] === "seed") {
  for (let pr = 100; pr <= 110; pr++)
    if (recordLegacyIntent(repo, pr, "review-merger[bot]", admitted, base, null) === null)
      process.exit(1);
} else {
  await settleMergeJournal(repo, io(), 0, 0);
  console.log(JSON.stringify({
    previouslyAttempted: previouslyAttempted(repo, 110, head),
    events: await events(110),
  }));
}
`,
    );
    expectSpawnExit(await w.dispatch(["seed"], script), 0);
    for (let n = 0; n < 2; n++)
      expectSpawnExit(await w.dispatch([], script), 0);
    const last = await w.dispatch([], script);
    expectSpawnExit(last, 0);
    expect(JSON.parse(last.stdout)).toEqual({
      previouslyAttempted: true,
      events: [
        "delegated merge intent",
        "delegated merge merged",
        "delegated merge audited",
      ],
    });
  } finally {
    w.close();
  }
}, 30_000);

test("only provably unsent attempts earn a bounded retry", async () => {
  const w = world();
  try {
    const script = entry(
      w,
      `
const states = [];
const first = armMergeVerification(repo, 7, "review-merger[bot]", admitted, base, null);
states.push(previouslyAttempted(repo, 7, head));
recordMergeRefusal(repo, first, "local quota denied before fetch");
states.push(previouslyAttempted(repo, 7, head));
const second = armMergeVerification(repo, 7, "review-merger[bot]", admitted, base, null);
states.push(second?.retry ?? null);
recordMergeRefusal(repo, second, "cancelled before fetch");
states.push(previouslyAttempted(repo, 7, head));
const third = armMergeVerification(repo, 7, "review-merger[bot]", admitted, base, null);
states.push(third?.retry ?? null);
recordMergeRefusal(repo, third, "cancelled before fetch");
states.push(previouslyAttempted(repo, 7, head));
states.push(armMergeVerification(repo, 7, "review-merger[bot]", admitted, base, null));
armMergeVerification(repo, 8, "review-merger[bot]", admitted, base, null);
states.push(previouslyAttempted(repo, 8, head));
states.push(armMergeVerification(repo, 8, "review-merger[bot]", admitted, base, null));
console.log(JSON.stringify(states));
`,
    );
    const run = await w.dispatch([], script);
    expectSpawnExit(run, 0);
    expect(JSON.parse(run.stdout)).toEqual([
      true,
      false,
      1,
      false,
      2,
      true,
      null,
      true,
      null,
    ]);
  } finally {
    w.close();
  }
}, 30_000);

test("a merged response on a retargeted base is closed, never stamped as this merge", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(outcome(7, merged("release"))),
    );
    const script = entry(
      w,
      `
recordLegacyIntent(repo, 7, "review-merger[bot]", admitted, base, null);
await settleMergeJournal(repo, io(), 0, 0);
console.log(JSON.stringify(await events(7)));
`,
    );
    const run = await w.dispatch([], script);
    expectSpawnExit(run, 0);
    expect(JSON.parse(run.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge closed",
    ]);
  } finally {
    w.close();
  }
}, 30_000);

test("an indeterminate reconciliation backs off and escalates as exhausted, not audited", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(
        outcome(7, {
          state: "open",
          merged: false,
          head: { sha: HEAD_SHA },
          base: { ref: "main" },
        }),
      ),
    );
    const script = entry(
      w,
      `
if (process.argv[2] === "seed") {
  recordLegacyIntent(repo, 7, "review-merger[bot]", admitted, base, null);
} else {
  await settleMergeJournal(repo, io(), 0, Number(process.argv[3]));
  console.log(JSON.stringify(await events(7)));
}
`,
    );
    expectSpawnExit(await w.dispatch(["seed"], script), 0);
    for (const now of [0, 60_000, 360_000, 1_260_000]) {
      const run = await w.dispatch(["run", String(now)], script);
      expectSpawnExit(run, 0);
      expect(JSON.parse(run.stdout)).toEqual(["delegated merge intent"]);
    }
    const exhausted = await w.dispatch(["run", "4860000"], script);
    expectSpawnExit(exhausted, 0);
    expect(JSON.parse(exhausted.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge exhausted",
    ]);
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(outcome(7, merged())),
    );
    const fenced = await w.dispatch(["run", "999999999"], script);
    expectSpawnExit(fenced, 0);
    expect(JSON.parse(fenced.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge exhausted",
    ]);
  } finally {
    w.close();
  }
}, 45_000);

test("a failed audit waits for its persisted cadence before succeeding", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(outcome(7, merged())),
    );
    const script = entry(
      w,
      `
import { appendFileSync, existsSync } from "node:fs";
const calls = ${JSON.stringify(join(w.dir, "audit-reads.log"))};
const unavailable = ${JSON.stringify(join(w.dir, "audit-unavailable"))};
const countingComments = {
  async read() {
    appendFileSync(calls, "read\\n");
    return existsSync(unavailable)
      ? { ok: false, failure: { code: "unreachable", reason: "comments unreadable" } }
      : { ok: true, value: [{ user: { login: "dispatcher" }, body: "<!-- jig-delegated-merge:" + head + " -->" }] };
  },
  forget() {},
};
if (process.argv[2] === "seed") {
  recordLegacyIntent(repo, 7, "review-merger[bot]", admitted, base, null);
} else {
  await settleMergeJournal(repo, { ...io(), comments: countingComments }, 0, Number(process.argv[3]));
  console.log(JSON.stringify(await events(7)));
}
`,
    );
    writeFileSync(join(w.dir, "audit-unavailable"), "1");
    expectSpawnExit(await w.dispatch(["seed"], script), 0);
    const first = await w.dispatch(["run", "0"], script);
    expectSpawnExit(first, 0);
    expect(JSON.parse(first.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge merged",
    ]);
    const immediate = await w.dispatch(["run", "1"], script);
    expectSpawnExit(immediate, 0);
    expect(JSON.parse(immediate.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge merged",
    ]);
    writeFileSync(join(w.dir, "audit-unavailable"), "");
    const { rmSync, readFileSync } = await import("node:fs");
    rmSync(join(w.dir, "audit-unavailable"));
    const due = await w.dispatch(["run", "60000"], script);
    expectSpawnExit(due, 0);
    expect(JSON.parse(due.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge merged",
      "delegated merge audited",
    ]);
    expect(readFileSync(join(w.dir, "audit-reads.log"), "utf8")).toBe(
      "read\nread\n",
    );
  } finally {
    w.close();
  }
}, 30_000);

test("a pending verification outside its own repository stops the host, raises one host need, and is released from any repository", async () => {
  const w = world();
  try {
    const script = entry(
      w,
      `
import { applyNotices } from ${JSON.stringify(resolve(import.meta.dir, "../lib/actions/notify.ts"))};
import { noticeComment } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/notice-comment.ts"))};
import { NOTICES_BRANCH, NOTICES_NAME } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/port.ts"))};
import { stateRoot } from ${JSON.stringify(resolve(import.meta.dir, "../receipts.ts"))};
import { hostStop } from ${JSON.stringify(pause)};
import { readFileSync, writeFileSync } from "node:fs";
const arm = (slug, pr) => armMergeVerification(slug, pr, "review-merger[bot]", admitted, base, null);
switch (process.argv[2]) {
  case "seed":
    if (arm(repo, 7) === null) process.exit(1);
    break;
  case "other": {
    mkdirSync(process.env.JIG_HOME, { recursive: true });
    const recovered = recoverMergeVerification("example/other");
    if (recovered === null || recovered.action === undefined) process.exit(2);
    if (recovered.detail !== "Delegated merges wait for verification of https://github.com/" + repo + "/pull/7")
      process.exit(3);
    const need = recovered.action;
    if (need.cause !== "needs-person" ||
        need.target !== "delegated merge of " + repo + " PR #7" ||
        need.notice.key !== "host delegated merge needs attention: unverified at head " + head + " in " + repo + " PR #7" ||
        !need.reason.includes("paused by merge.pause"))
      process.exit(4);
    if (hostStop() === null) process.exit(5);
    const pending = pendingMergeVerification();
    if (pending === null || pending.stopped !== true || pending.reason === null)
      process.exit(6);
    if (arm("example/other", 8) !== null) process.exit(7);
    const rows = rowsFor(repo, "PR #7");
    if (!rows.ok || !rows.value.some((row) => row.event === "delegated merge mismatch"))
      process.exit(8);
    console.log(JSON.stringify(need));
    break;
  }
  case "suppress": {
    const need = JSON.parse(readFileSync(process.env.ACTION, "utf8"));
    const card = { comment: NOTICES_NAME, unread: false };
    const sent = [];
    const runtime = {
      async notify(_target, message) {
        sent.push(message);
        card.comment = noticeComment(card, message, false, new Set()) ?? card.comment;
        card.unread = true;
        return { ok: true, detail: "written", comment: card.comment, unread: true };
      },
    };
    const state = {
      root: stateRoot(),
      runtime,
      machine: { runtimeTimeoutMs: 1000, workspaceTimeoutMs: 1000 },
    };
    const workspace = {
      id: "notices",
      path: join(stateRoot(), "notices"),
      branch: NOTICES_BRANCH,
      prs: [],
      items: [],
      agents: [],
      unverifiableTerminals: 0,
      comment: card.comment,
      unread: card.unread,
      name: NOTICES_NAME,
    };
    const outcomes = [];
    for (const slug of [repo, "example/other"]) {
      const report = { path: "/repo", slug, records: [], unplaced: [], notifications: [], quiet: [], actions: [need] };
      await applyNotices(
        state,
        { path: "/repo", slug, defaultBranch: "main" },
        report,
        { ok: true, source: "test", workspaces: [workspace] },
        { branch: null, lingerMs: 0, renotifyAfterMs: 0 },
      );
      outcomes.push(...report.notifications.map((n) => n.outcome));
    }
    console.log(JSON.stringify({ outcomes, sent: sent.length }));
    break;
  }
  case "release": {
    rmSync(join(process.env.JIG_HOME, "merge.pause"));
    if (recoverMergeVerification("example/other") !== null) process.exit(5);
    if (arm("example/other", 8) === null) process.exit(6);
    break;
  }
}
`,
    );
    expectSpawnExit(await w.dispatch(["seed"], script), 0);
    const other = await w.dispatch(["other"], script);
    expectSpawnExit(other, 0);
    const actionPath = join(w.dir, "host-need.json");
    writeFileSync(actionPath, other.stdout);
    const suppressed = await w.dispatch(["suppress"], script, {
      ACTION: actionPath,
    });
    expectSpawnExit(suppressed, 0);
    expect(JSON.parse(suppressed.stdout)).toEqual({
      outcomes: ["sent", "suppressed"],
      sent: 1,
    });
    expectSpawnExit(await w.dispatch(["release"], script), 0);
  } finally {
    w.close();
  }
}, 30_000);

test("an interrupted verification survives restart and holds every repository until the host stop is written", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify(outcome(7, merged())),
    );
    const script = entry(
      w,
      `
const app = "review-merger[bot]";
const arm = (slug, pr) => armMergeVerification(slug, pr, app, admitted, base, null);
switch (process.argv[2]) {
  case "seed":
    if (arm(repo, 7) === null) process.exit(1);
    break;
  case "recover": {
    await settleMergeJournal(repo, io());
    const pending = pendingMergeVerification();
    if (pending?.attempt.pr !== 7 || arm("example/other", 8) !== null)
      process.exit(2);
    console.log(JSON.stringify(await events(7)));
    recordMergeMismatch(repo, pending.attempt, "no verified answer", false,
      { code: "unreachable", reason: "the connection was reset while the answer was read" });
    const rows = rowsFor(repo, "PR #7");
    if (!rows.ok) process.exit(7);
    const mismatch = rows.value.find((row) => row.event === "delegated merge mismatch");
    if (mismatch?.reason !== "no verified answer Underlying failure (unreachable): the connection was reset while the answer was read.")
      process.exit(8);
    break;
  }
  case "persist": {
    const pending = pendingMergeVerification();
    if (pending?.reason !== "no verified answer" || arm("example/other", 8) !== null)
      process.exit(3);
    mkdirSync(process.env.JIG_HOME, { recursive: true });
    const pause = recoverMergeVerification(repo);
    if (pause?.action?.cause !== "needs-person") process.exit(4);
    console.log(JSON.stringify(await events(7)));
    break;
  }
  case "deliver": {
    const recovered = recoverMergeVerification(repo);
    if (recovered?.action?.cause !== "needs-person" ||
        !recovered.action.reason.includes("no verified answer") ||
        arm("example/other", 8) !== null)
      process.exit(5);
    rmSync(join(process.env.JIG_HOME, "merge.pause"));
    if (recoverMergeVerification(repo) !== null || arm("example/other", 8) === null)
      process.exit(6);
    break;
  }
}
`,
    );
    expectSpawnExit(await w.dispatch(["seed"], script), 0);
    const recovered = await w.dispatch(["recover"], script);
    expectSpawnExit(recovered, 0);
    expect(JSON.parse(recovered.stdout)).toEqual(["delegated merge intent"]);
    const paused = await w.dispatch(["persist"], script);
    expectSpawnExit(paused, 0);
    expect(JSON.parse(paused.stdout)).toEqual([
      "delegated merge intent",
      "delegated merge mismatch",
    ]);
    expectSpawnExit(await w.dispatch(["deliver"], script), 0);
  } finally {
    w.close();
  }
}, 30_000);

test("a mismatch event fences an attempt even if a refusal event is also present on the same key", async () => {
  const w = world();
  try {
    const script = entry(
      w,
      `
const app = "review-merger[bot]";
const attempt = armMergeVerification(repo, 13, app, admitted, base, null);
if (attempt === null) process.exit(1);
recordMergeMismatch(repo, attempt, "observed mismatch", false);
recordMergeRefusal(repo, attempt, "late unsent refusal");
console.log(JSON.stringify({
  previouslyAttempted: previouslyAttempted(repo, 13, head),
  rearmed: armMergeVerification(repo, 13, app, admitted, base, null) !== null,
  pendingPreserved: pendingMergeVerification()?.reason === "observed mismatch",
  otherTargetBlocked: armMergeVerification(repo, 14, app, admitted, base, null) === null,
}));
`,
    );
    const out = await w.dispatch([], script);
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout)).toEqual({
      previouslyAttempted: true,
      rearmed: false,
      pendingPreserved: true,
      otherTargetBlocked: true,
    });
  } finally {
    w.close();
  }
}, 30_000);
