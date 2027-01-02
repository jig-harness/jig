// Scope: what the tests of a whole Hub ask on every route a viewer reaches. The
// routes come from the table that the Hub mounts, so one without a question
// here fails every test that asks them all.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { mountedRoutes } from "../../packages/hub/src/server/routes.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import { aTask, question } from "./hub-topic-requests.ts";
import { tool } from "./hub-viewer-fixture.ts";
import { frame } from "./hub-viewer-requests.ts";
import { FORGE } from "./hub-work-fixture.ts";

export const DIGEST = `sha256:${"e".repeat(64)}`;

/** The names by which a caller asks about work. */
interface Named {
  readonly issue: string;
  readonly pull: string;
  readonly repository: string;
  readonly requestId: string;
  readonly holdId: string;
  readonly inboxId: string;
  /** Where the caller last read the changes. */
  readonly cursor: string;
}
export const ABSENT = {
  issue: `issue:${FORGE}:9999:3`,
  pull: `pull:${FORGE}:9999:9`,
  repository: "sample/absent",
  requestId: "00000000-0000-4000-8000-000000000000",
  holdId: `hold:${"0".repeat(32)}`,
  inboxId: "inbox-of-nothing",
};

const write = (workId: string) => ({
  workId,
  idempotencyKey: "from-outside",
  expectedEvidenceRevision: 1,
});

const teamWrite = { teamId: "absent", idempotencyKey: "from-outside" };

/** What each route is asked about hidden work: once or in several forms. */
const topic = { topicId: `topic_${"0".repeat(32)}` };
const askId = `ask_${"0".repeat(32)}`;
const read = { askId, revision: 1, digest: DIGEST };
const ASKS: Readonly<Record<string, (named: Named) => readonly object[]>> = {
  "viewer.hello": () => [{ clientKind: "browser", protocolVersions: [1] }],
  "api.describe": () => [{}],
  "hub.version": () => [{}],
  "export.start": () => [{}, { collections: ["work"] }],
  // The places it hands out are asked in hub-export.test.ts.
  "export.page": ({ cursor }) => [{ cursor }],
  "health.check": () => [{}],
  "health.use": () => [{}],
  "health.caching": () => [{}],
  "health.stall": () => [{}],
  "health.totals": () => [{ days: 7 }],
  "health.deliveries": () => [{ days: 7 }],
  "priorities.status": () => [{}],
  "rollout.status": () => [{}],
  "host.capacity": () => [{}],
  "push.config": () => [{}],
  "viewer.token.list": () => [{}],
  "viewer.token.issue": ({ repository }) => [
    {
      idempotencyKey: `wide-${repository}`,
      label: "wide",
      tokenClass: "human-cli",
      capabilities: ["work.read"],
      repositories: [repository],
      ttlMs: 60_000,
    },
  ],
  "viewer.token.refresh": () => [
    { idempotencyKey: "other", tokenId: "f".repeat(32) },
  ],
  "viewer.token.revoke": () => [
    { idempotencyKey: "other", tokenId: "f".repeat(32) },
  ],
  "viewer.snapshot": ({ repository }) => [
    { views: ["work", "merge", "inbox", "health"] },
    {
      views: ["work", "merge", "inbox", "health"],
      repoFilter: repository,
    },
  ],
  "viewer.changes": ({ cursor }) => [{ cursor }],
  "work.list": ({ repository }) => [
    {},
    { filter: { repoIds: [repository] } },
    { filter: { group: "outside", repoIds: [repository] } },
  ],
  "work.show": ({ issue: one, pull }) => [{ workId: one }, { workId: pull }],
  "work.diff": ({ pull }) => [{ workId: pull }],
  "work.rounds": ({ pull }) => [{ workId: pull }],
  "work.publication.show": ({ issue: one }) => [{ workId: one }],
  "work.publication.decide": ({ issue: one }) => [
    {
      workId: one,
      attempt: 1,
      digest: DIGEST,
      idempotencyKey: "from-outside",
      action: "approve",
    },
  ],
  "work.answer": ({ issue: one, inboxId }) => [
    {
      workId: one,
      expectedOccurrenceId: inboxId,
      questionDigest: DIGEST,
      option: "A",
      idempotencyKey: "from-outside",
    },
  ],
  "work.dispatch": ({ issue: one }) => [write(one)],
  "work.hold": ({ issue: one }) => [{ ...write(one), reason: "Mine" }],
  "work.retry": ({ issue: one }) => [{ ...write(one), attempt: 1 }],
  "work.release": ({ issue: one, holdId }) => [{ ...write(one), holdId }],
  "work.stop": ({ issue: one }) => [
    {
      workId: one,
      idempotencyKey: "from-outside",
      scope: "drive",
      reason: "Mine",
    },
  ],
  "merge.show": ({ pull }) => [{ workIds: [pull] }],
  "merge.wish": ({ pull }) => [
    {
      ...write(pull),
      prNumber: 9,
      mode: "merge",
      expectedHeadSha: "a".repeat(40),
      expectedBaseRef: "main",
    },
  ],
  "merge.withdraw": ({ pull, requestId }) => [
    { workId: pull, requestId, idempotencyKey: "from-outside" },
  ],
  "inbox.list": () => [{}],
  "inbox.post": ({ repository, issue: one }) => [
    {
      repoId: repository,
      workId: one,
      kind: "message",
      text: "From outside",
      idempotencyKey: "from-outside",
    },
  ],
  "write.check": ({ inboxId }) => [{ inboxId }],
  "write.settle": ({ inboxId }) => [
    { inboxId, evidence: DIGEST, answer: "did-not-arrive" },
  ],
  "request.show": ({ requestId }) => [{ requestId }],
  "receipt.get": ({ issue: one }) => [{ workId: one, receiptId: "r1" }],
  "thread.get": ({ pull }) => [{ workId: pull, threadId: "t1" }],
  "working-set": ({ repository }) => [
    {},
    { repositories: [repository], expectedRevision: 0 },
  ],
  "teams.list": () => [{}],
  "teams.create": () => [
    { ...teamWrite, teamId: "outside", groups: ["outside"], hostIds: [] },
  ],
  "teams.replace": () => [
    { ...teamWrite, expectedTeamRevision: 9, groups: ["outside"], hostIds: [] },
  ],
  "teams.remove": () => [{ ...teamWrite, expectedTeamRevision: 9 }],
  "teams.history": () => [{}],
  // It takes nothing to ask with: hub-topic-own.test.ts.
  "topic.own": () => [{}],
  // hub-topic-page.test.ts has whoever has a part in a topic.
  "topic.list": () => [{}],
  "topic.page": () => [topic],
  "topic.question": () => [{ ...topic, number: 1 }],
  "topic.archive": () => [
    { ...topic, archived: true, idempotencyKey: "other" },
  ],
  // Only a token for an agent gets further: hub-topic-access.test.ts.
  "topic.read": () => [{ view: "find" }, { view: "brief", ...topic }],
  "topic.wait": () => [
    { ...topic, term: 1, leadKey: "k".repeat(43), after: 0, waitMs: 0 },
  ],
  "topic.write": () => [
    { act: "create", title: "Mine", idempotencyKey: "other" },
    { act: "lead", ...topic, revision: 1, idempotencyKey: "other" },
  ],
  "decision.ask": () => [
    {
      ...topic,
      revision: 1,
      term: 1,
      leadKey: "k".repeat(43),
      idempotencyKey: "other",
      questions: [question("Q1")],
    },
  ],
  "task.write": () => [
    {
      act: "add",
      ...topic,
      revision: 1,
      term: 1,
      leadKey: "k".repeat(43),
      idempotencyKey: "other",
      task: aTask(),
    },
  ],
  // hub-tasks.test.ts has whoever was handed one.
  "task.list": () => [{}, { askId }],
  "task.done": () => [{ ...read, doneSeen: 0, idempotencyKey: "other" }],
  "task.tell": () => [
    { text: "Mine", ...read, doneSeen: 0, idempotencyKey: "other" },
  ],
  // hub-decision-answers.test.ts has whoever was asked something.
  "decision.list": () => [{}, { askId }],
  "decision.answer": () => [
    { ...read, answerSeen: 0, option: "o1", idempotencyKey: "other" },
  ],
  "decision.tell": () => [
    {
      act: "words",
      text: "Mine",
      ...read,
      answerSeen: 0,
      idempotencyKey: "other",
    },
    { act: "explain", ...read, answerSeen: 0, idempotencyKey: "other" },
  ],
  "decision.later": () => [{ askId, later: true }],
};

/** Every route a viewer reaches, on both listeners. */
export const ROUTES = (["feed", "auth"] as const).flatMap((listener) =>
  mountedRoutes(listener).flatMap(({ path, method, route }) =>
    route.audience === "native" ? [] : [{ listener, path, method, route }],
  ),
);

export type Route = (typeof ROUTES)[number];
export const wayOf = ({ listener, route }: Route) =>
  `${listener} ${route.audience}`;

/** The message of a route's operation, as its audience wraps it. */
export function messageFor({ route }: Route, payload: object): object {
  const { name, tool: mcpTool, contract } = route;
  const message = { ...frame(name, payload), v: contract.version };
  return mcpTool ? tool(mcpTool, message) : message;
}

const ORDER = Object.keys(ASKS);

/** Every message this table has for the routes, in the table's order: a write
 * changes what a later read shows. */
export const questionsAbout = (
  named: Omit<Named, "cursor">,
  /** Where the caller has read the changes to, in each way. */
  cursors: Readonly<Record<string, string>>,
  routes: readonly Route[],
) =>
  routes
    .toSorted(
      (a, b) => ORDER.indexOf(a.route.name) - ORDER.indexOf(b.route.name),
    )
    .flatMap((at) => {
      const payloads = ASKS[at.route.name];
      assert(payloads, `${at.route.name} has no question about hidden work`);
      const cursor = cursors[wayOf(at)] ?? "";
      return payloads({ ...named, cursor }).map((payload, index) => ({
        at,
        payload,
        label: `${wayOf(at)} ${at.route.name} ${index}`,
      }));
    });

/** Everything the Hub keeps, by table. */
export function kept({ config }: TestHub) {
  using db = new Database(config.databasePath, { readonly: true });
  return Object.fromEntries(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).values()]),
  );
}
