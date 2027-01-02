// Scope: company sign-in as a whole, for two people of one company: Ada, an
// administrator who may also merge, and Ben, who reads one repository. Both
// sign in through the trusted front. Every operation that the Hub mounts for a
// signed-in browser and for the tokens made from its session is asked as each
// of them: Ben learns nothing of the other repository or of any machine, and
// cannot merge, dispatch or steer, not even in his own repository. Revoking
// him ends all of it at his next request.
// Two ways are not here, because signing in opens neither: the front's own
// viewers and tokens on the listener for signing in
// (hub-viewer-disclosure.test.ts).
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { mountedRoutes } from "../../packages/hub/src/server/routes.ts";
import { openDirectDispatch } from "./hub-dispatch-fixture.ts";
import {
  enrollmentScratch,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { publisherPoll, wish } from "./hub-merge-fixture.ts";
import { READERS } from "./hub-oidc-fixture.ts";
import { REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { type Seen, signInProvider } from "./hub-oidc-sign-in-fixture.ts";
import {
  adminsOf,
  CANARY,
  company,
  HIDDEN_PULL,
  HOST_LABEL,
  openCompany,
  openFront,
  type Person,
  RIGHTS,
} from "./hub-two-people-fixture.ts";
import {
  ABSENT,
  kept,
  messageFor,
  questionsAbout,
  type Route,
  ROUTES,
  wayOf,
} from "./hub-viewer-questions.ts";
import { makeDevice, makeVapid, PUBLIC_DNS } from "./hub-web-push-fixture.ts";
import { HIDDEN, ISSUE, PULL, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

const WAYS = ["auth browser", "feed cli", "feed mcp"];
const REACHED = ROUTES.filter((at) => WAYS.includes(wayOf(at)));
/** What a browser asks about itself, and no question about any work. */
const OWN_DEVICE = ["push.subscribe", "push.unsubscribe"];
const ASKED = REACHED.filter(({ route }) => !OWN_DEVICE.includes(route.name));
const NAMES = {
  hidden: {
    ...ABSENT,
    issue: HIDDEN,
    pull: HIDDEN_PULL,
    repository: SECRETS.repoId,
  },
  own: { ...ABSENT, issue: ISSUE, pull: PULL, repository: WIDGETS.repoId },
};

const NO = "403 outside-scope";
const NONE = "404 not-found";
const SAME = [NONE, NONE, NONE] as const;
const STEERS = [NO, NO, "200"] as const;
const NEVER = [NO, NO, NO] as const;
type Answers = readonly [benHidden: string, benOwn: string, adaHidden: string];

/** What each question is answered: Ben on the hidden repository, Ben on his
 * own, and Ada on the hidden one. The words after a status are the facts of
 * the hidden repository and of the machine that the answer holds. */
const ANSWERS: Readonly<Record<string, Answers>> = {
  "viewer.hello 0": ["200", "200", "200"],
  "api.describe 0": ["200", "200", "200"],
  "hub.version 0": ["200", "200", "200"],
  // Neither of them may export. hub-export.test.ts has who may.
  "export.start 0": NEVER,
  "export.start 1": NEVER,
  "export.page 0": NEVER,
  "health.use 0": [NO, NO, "200 host"],
  "health.caching 0": [NO, NO, "200"],
  "health.stall 0": [NO, NO, NONE],
  "health.totals 0": [NO, NO, "200 repository"],
  "health.deliveries 0": [NO, NO, "200 repository"],
  "priorities.status 0": STEERS,
  "rollout.status 0": [NO, NO, NONE],
  "host.capacity 0": [NO, NO, "200 host,label"],
  "push.config 0": ["200", "200", "200"],
  "viewer.token.list 0": ["200", "200", "200 repository"],
  "viewer.token.issue 0": [NO, "200", "200 repository"],
  "viewer.token.refresh 0": SAME,
  "viewer.token.revoke 0": SAME,
  "viewer.snapshot 0": ["200", "200", "200 repository,issue,pull,host,label"],
  "viewer.snapshot 1": ["200", "200", "200 repository,issue,pull,host,label"],
  "viewer.changes 0": ["200", "200", "200"],
  "work.list 0": ["200", "200", "200 repository,issue,pull,host"],
  "work.list 1": ["200", "200", "200 repository,issue,pull,host"],
  "work.list 2": ["200", "200", "200"],
  "work.show 0": [NONE, "200 label", "200 repository,issue,host,label"],
  "work.show 1": [NONE, "200", "200 repository,pull"],
  "work.diff 0": [NONE, "200 file", "200 file"],
  "work.rounds 0": [NO, "200", "200 repository"],
  "work.publication.show 0": [NO, NO, "200 file"],
  "work.publication.decide 0": [NO, NO, "409 stale-revision"],
  "work.answer 0": [NO, NO, "409 stale-revision"],
  "work.dispatch 0": [NO, NO, NONE],
  "work.hold 0": STEERS,
  "work.retry 0": [NO, NO, "409 work-stopped"],
  "work.release 0": [NO, NO, "409 stale-revision"],
  "work.stop 0": STEERS,
  "merge.show 0": ["200", "200", "200 repository,pull"],
  "merge.wish 0": [NO, NO, "403 effect-forbidden"],
  "merge.withdraw 0": [NO, NO, NONE],
  "inbox.list 0": ["200", "200", "200"],
  "inbox.post 0": STEERS,
  "working-set 0": ["200", "200", "200"],
  "working-set 1": [NO, "200", "200 repository"],
  "write.check 0": [NO, NO, NONE],
  "write.settle 0": [NO, NO, NONE],
  // This Hub serves none of these to anyone.
  "request.show 0": SAME,
  "receipt.get 0": [NO, NO, NONE],
  "thread.get 0": SAME,
  "teams.list 0": [NO, NO, "200"],
  "teams.create 0": NEVER,
  "teams.replace 0": NEVER,
  "teams.remove 0": NEVER,
  "teams.history 0": NEVER,
  // Neither has a topic here. hub-topic-own.test.ts has those.
  "topic.own 0": ["200", "200", "200"],
  "topic.list 0": ["200", "200", "200"],
  "topic.page 0": SAME,
  "topic.question 0": SAME,
  "topic.archive 0": SAME,
  // Neither has a token for an agent here. hub-topic-access.test.ts has those.
  "topic.read 0": NEVER,
  "topic.read 1": NEVER,
  "topic.wait 0": NEVER,
  "topic.write 0": NEVER,
  "topic.write 1": NEVER,
  "decision.ask 0": NEVER,
  "task.write 0": NEVER,
  // Nobody asked them anything. hub-decision-answers.test.ts has who was asked.
  "decision.list 0": ["200", "200", "200"],
  "decision.list 1": SAME,
  "decision.answer 0": SAME,
  "decision.tell 0": SAME,
  "decision.tell 1": SAME,
  "decision.later 0": SAME,
  // Nor handed them a task. hub-tasks.test.ts has who was.
  "task.list 0": ["200", "200", "200"],
  "task.list 1": SAME,
  "task.done 0": SAME,
  "task.tell 0": SAME,
};
const NOT_PASSED = "auth browser health.check 0";
/** A token opens no session and makes no other token. */
const IN_ONE_WAY: Readonly<Record<string, Answers>> = {
  "feed cli viewer.hello 0": NEVER,
  "feed cli viewer.token.issue 0": NEVER,
  "feed cli viewer.token.refresh 0": NEVER,
  // The front passes this path on to nobody, and this Hub has no such report.
  [NOT_PASSED]: ["404", "404", "404"],
  "feed cli health.check 0": [NO, NO, NONE],
};

const codeOf = (body: string) =>
  /"code":"([^"]+)"/.exec(body.replaceAll("\\", ""))?.[1];

/** One signed-in person, who sends any message in each way a session opens. */
async function everyWay(
  hub: TestHub,
  person: Person,
  capabilities: readonly string[],
) {
  const tokens = {
    "feed cli": await person.token("human-cli", capabilities),
    "feed mcp": await person.token("human-mcp", capabilities),
  };
  async function send(at: Route, payload: object) {
    const { path, method } = at;
    const way = wayOf(at);
    const message = messageFor(at, payload);
    const hasBody = method !== "GET";
    if (way === "auth browser")
      return await (hasBody ? person.post(path, message) : person.get(path));
    assert(way === "feed cli" || way === "feed mcp");
    const response = await fetch(`${hub.listeners.feed.origin}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...tokens[way].headers },
      ...(hasBody ? { body: JSON.stringify(message) } : {}),
    });
    return { status: response.status, body: await response.text() };
  }
  const cursors: Record<string, string> = {};
  for (const at of ASKED)
    if (at.route.name === "viewer.snapshot") {
      const { status, body } = await send(at, { views: ["work"] });
      const cursor = /"cursor\\?":\\?"([^"\\]+)/.exec(body)?.[1];
      assert(status === 200 && cursor, body);
      cursors[wayOf(at)] = cursor;
    }
  return {
    tokens,
    async sweep(names: typeof ABSENT) {
      const told = new Map<string, Pick<Seen, "status" | "body">>();
      for (const { at, payload, label } of questionsAbout(
        names,
        cursors,
        ASKED,
      ))
        told.set(label, await send(at, payload));
      return told;
    },
  };
}

test("a reader learns and does nothing beyond one repository, on every route", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, ada, ben, runner } = scene;
  const asBen = await everyWay(hub, ben, RIGHTS.ben);
  const asAda = await everyWay(hub, ada, RIGHTS.ada);
  const before = kept(hub);
  const hidden = await asBen.sweep(NAMES.hidden);
  expect(kept(hub)).toEqual(before);
  const own = await asBen.sweep(NAMES.own);
  const administered = await asAda.sweep(NAMES.hidden);

  const facts = {
    repository: SECRETS.repoId,
    ...CANARY,
    host: runner.hostId,
    label: HOST_LABEL,
  };
  const said = (answer?: Pick<Seen, "status" | "body">) => {
    assert(answer);
    const { status, body } = answer;
    const told = Object.entries(facts)
      .filter(([, fact]) => body.includes(fact))
      .map(([name]) => name);
    return `${status} ${status === 200 ? told.join() : (codeOf(body) ?? "")}`.trim();
  };
  const actual: Record<string, Answers> = {};
  const expected: Record<string, Answers | undefined> = {};
  for (const [label, answer] of hidden) {
    actual[label] = [
      said(answer),
      said(own.get(label)),
      said(administered.get(label)),
    ];
    const question = label.split(" ").slice(2).join(" ");
    expected[label] = IN_ONE_WAY[label] ?? ANSWERS[question];
  }
  expect(actual).toEqual(expected as Record<string, Answers>);

  // Neither person reaches the other's tokens by their ids.
  const taken = asAda.tokens["feed cli"];
  for (const verb of ["refresh", "revoke"]) {
    const answer = await ben.ask(`viewer.token.${verb}`, {
      idempotencyKey: `take-${verb}`,
      tokenId: taken.id,
    });
    expect({ verb, status: answer.status }).toEqual({ verb, status: 404 });
  }
  const list = await ben.ask("viewer.token.list");
  expect(JSON.stringify(list.payload)).not.toContain(taken.id);
}, 30_000);

test("one who sees a shared machine sees no work of the repository beside theirs", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, runner } = scene;
  const cy = scene.person("cy", ["watchers"]);
  assert.equal((await cy.signIn()).status, 303);
  const asCy = await everyWay(hub, cy, [
    "work.read",
    "health.read",
    "fleet.read",
  ]);
  const told = [
    ...(await asCy.sweep(NAMES.own)),
    ...(await asCy.sweep(NAMES.hidden)),
  ];
  const machine = told.filter(([, { body }]) => body.includes(runner.hostId));
  expect(machine.map(([label]) => label)).toContain(
    "auth browser host.capacity 0",
  );
  // The machine worked for the hidden repository last.
  const peers = [
    SECRETS.repoId,
    HIDDEN,
    HIDDEN_PULL,
    CANARY.issue,
    CANARY.pull,
  ];
  for (const [label, { body }] of told)
    expect({
      label,
      peers: peers.filter((peer) => body.includes(peer)),
    }).toEqual({ label, peers: [] });
}, 30_000);

test("what a reader is refused, an administrator does", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, ada, ben, runner } = scene;
  /** Ben is refused, in his own repository too, and then Ada is not. */
  async function onlyAda(kind: string, payload: object) {
    const refused = await ben.ask(kind, payload);
    expect({ kind, ...refused }).toMatchObject({
      kind,
      status: 403,
      payload: { code: "outside-scope" },
    });
    const done = await ada.ask(kind, payload);
    expect({ kind, ...done }).toMatchObject({ kind, status: 200 });
    return done.payload;
  }
  const publisher = async (repository: string) => {
    const enrollment = runner.host.state.read();
    assert(enrollment);
    const { payload } = await signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/merge/send",
      {
        kind: "merge.send",
        v: 1,
        id: crypto.randomUUID(),
        payload: { ...publisherPoll, repositories: [repository] },
      },
    )();
    return payload as object;
  };
  for (const { issue, pull, repository } of [NAMES.own, NAMES.hidden]) {
    // The publisher says that it can merge here.
    expect(await publisher(repository)).toEqual({ step: "idle" });
    const shown = await ada.ask("merge.show", {
      workIds: [pull],
    });
    const [control] = shown.payload.items;
    expect(control).toMatchObject({ button: "merge" });
    const { payload: seen } = await ben.ask("merge.show", {
      workIds: [pull],
    });
    expect(seen.items.map(({ button }: { button: string }) => button)).toEqual(
      repository === WIDGETS.repoId ? ["none"] : [],
    );
    const { requestId } = await onlyAda(
      "merge.wish",
      wish(control.evidenceRevision, {
        workId: pull,
        prNumber: Number(pull.split(":").at(-1)),
        idempotencyKey: `wish-${repository}`,
      }),
    );
    expect(await publisher(repository)).toMatchObject({
      step: "prepare",
      target: { requestId },
    });
    await onlyAda("merge.withdraw", {
      workId: pull,
      requestId,
      idempotencyKey: `withdraw-${repository}`,
    });
    expect(await publisher(repository)).toEqual({ step: "idle" });

    const { preview } = await onlyAda("work.publication.show", {
      workId: issue,
    });
    await onlyAda("work.publication.decide", {
      workId: issue,
      attempt: 1,
      digest: preview.digest,
      idempotencyKey: `approve-${repository}`,
      action: "approve",
    });
    const work = await ada.ask("work.show", {
      workId: issue,
    });
    await onlyAda("work.hold", {
      workId: issue,
      expectedEvidenceRevision: work.payload.row.evidenceRevision,
      idempotencyKey: `hold-${repository}`,
      reason: "Wait for the review",
    });
  }
}, 30_000);

test("a reader starts no work, and an administrator does", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider([
    adminsOf("all"),
    { ...READERS, repositories: [REPO] },
  ]);
  const authSocket = join(scratch.directory, "auth.sock");
  await using env = await openDirectDispatch({
    scratch,
    signIn: { oidc: provider.oidc, authSocket },
  });
  using front = await openFront(scratch.directory, env.hub, authSocket);
  const person = company(env.hub, front, provider);
  const ada = person("ada", ["admins"]);
  const ben = person("ben", ["readers"]);
  for (const one of [ada, ben]) assert.equal((await one.signIn()).status, 303);
  const expectedEvidenceRevision = await env.seedIssue(12);
  const dispatchAs = (one: Person) =>
    one.ask("work.dispatch", {
      workId: WORK_ID,
      expectedEvidenceRevision,
      idempotencyKey: "from-the-dashboard",
    });
  expect(await dispatchAs(ben)).toMatchObject({
    status: 403,
    payload: { code: "outside-scope" },
  });
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(await dispatchAs(ada)).toMatchObject({ status: 200 });
  expect(JSON.stringify((await env.feed.poll(null)).events)).toContain(WORK_ID);
}, 30_000);

test("revoking a reader ends every way in at the next request", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, ada, ben } = scene;
  const asBen = await everyWay(hub, ben, RIGHTS.ben);
  const statuses = async () =>
    new Set(
      [...(await asBen.sweep(NAMES.own))]
        .filter(([label]) => label !== NOT_PASSED)
        .map(([, { status, body }]) => `${status} ${codeOf(body) ?? ""}`),
    );
  expect(await statuses()).toContain("200 ");
  await hub.admin.revokeViewer({ viewer: ben.name(), actor: "operator" });
  // A token says that it was revoked, and a session says nothing more.
  expect(await statuses()).toEqual(
    new Set(["401 token-revoked", "401 unauthorized"]),
  );
  expect((await ben.get("/auth/me")).status).toBe(401);
  // The provider still says that he is one of the readers.
  for (const again of [ben, scene.person("ben", ["readers", "admins"])]) {
    const answer = await again.signIn();
    expect(answer.status).toBe(403);
    expect(answer.body).toContain(ben.name());
    expect((await again.get("/auth/me")).status).toBe(401);
  }
  expect((await ada.get("/auth/me")).status).toBe(200);
}, 30_000);

test("each route of the session itself serves only the one who holds it", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { ada, ben } = scene;
  const asked = new Set(["GET /auth/login", "GET /auth/callback"]);
  const at = async (one: Person, method: "get" | "post", path: string) => {
    asked.add(`${method.toUpperCase()} ${path}`);
    return await one[method](path);
  };
  const me = await at(ben, "get", "/auth/me");
  expect(me.status).toBe(200);
  expect(me.body).not.toContain(SECRETS.repoId);
  expect(me.body).not.toContain("ada");
  for (const path of ["/auth/logout", "/auth/logout-all"]) {
    expect((await at(ben, "post", path)).status).toBe(200);
    expect((await at(ben, "get", "/auth/me")).status).toBe(401);
    expect((await at(ada, "get", "/auth/me")).status).toBe(200);
    expect((await ben.signIn()).status).toBe(303);
  }
  // A new route here needs a case in this test.
  const served = mountedRoutes("auth")
    .filter(({ route }) => route.audience === "native")
    .map(({ method, path }) => `${method} ${path}`);
  expect([...asked].toSorted()).toEqual(served.toSorted());
}, 30_000);

test("each person has the notices of their own devices only", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      sendRaw: async () => ({ status: 201, retryAfterHeader: null }),
    },
  });
  const { ada, ben } = scene;
  const device = (name: string) => ({
    endpoint: `https://fcm.googleapis.com/${name}/0`,
    keys: makeDevice().keys,
    eventKinds: ["pr-ready"],
  });
  const devices = async (one: Person) =>
    (await one.ask("push.config")).payload.activeCount;
  for (const [one, name] of [
    [ada, "ada"],
    [ben, "ben"],
  ] as const)
    expect(await one.ask("push.subscribe", device(name))).toMatchObject({
      status: 200,
    });
  expect([await devices(ada), await devices(ben)]).toEqual([1, 1]);
  const { endpoint } = device("ada");
  await ben.ask("push.unsubscribe", { endpoint });
  expect([await devices(ada), await devices(ben)]).toEqual([1, 1]);
  await ada.ask("push.unsubscribe", { endpoint });
  expect([await devices(ada), await devices(ben)]).toEqual([0, 1]);
  expect(
    REACHED.filter(({ route }) => OWN_DEVICE.includes(route.name)).map(wayOf),
  ).toEqual(["auth browser", "auth browser"]);
}, 30_000);
