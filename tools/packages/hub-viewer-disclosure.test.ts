// Scope: that no viewer operation of a whole Hub tells anything about a
// repository outside the viewer's grant. Every route that is mounted for the
// browser, the command line and MCP is asked about hidden work by its true
// names, and answers as it does about work that does not exist, and as a Hub
// does on which nothing happened to that work. A new route has to be added
// here before this passes.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  type ListenerRoute,
  mountedRoutes,
} from "../../packages/hub/src/server/routes.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  claimItem,
  enrollHost,
  escalatePush,
} from "./hub-viewer-inbox-fixture.ts";
import { tool } from "./hub-viewer-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  holdNamed,
  issue,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  keepIssue,
  keepPull,
  MINUTE,
  openWork,
  SECRETS,
} from "./hub-work-fixture.ts";

const RIGHTS = [
  "work.read",
  "work.operate",
  "health.read",
  "fleet.read",
] as const;
const LEASE = "7".repeat(32);
const DIGEST = `sha256:${"e".repeat(64)}`;

/** What only the hidden repository's work says. */
const FACTS = {
  repository: SECRETS.repoId,
  issueTitle: "Canary of the hidden issue",
  pullTitle: "Canary of the hidden pull request",
  author: "canary-author",
  message: "Canary of the hidden message",
  hold: "Canary of the hidden hold",
  file: "canary/hidden.ts",
};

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
const ABSENT = {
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

/** Routes that take or tell nothing but the caller's own session or device. */
const OWN = new Set([
  "auth.session.manage",
  "health.check",
  "push.subscribe",
  "push.unsubscribe",
]);

/** Routes that this Hub answers to nobody here: it does not serve them, or
 * has nothing of the kind to show. */
const UNANSWERED = [
  "health.stall",
  "merge.withdraw",
  "priorities.status",
  "receipt.get",
  "request.show",
  "rollout.status",
  "thread.get",
  "viewer.token.refresh",
  "viewer.token.revoke",
  "work.dispatch",
  "work.publication.decide",
  "work.publication.show",
];

/** What each route is asked about hidden work: once or in several forms. */
const ASKS: Readonly<Record<string, (named: Named) => readonly object[]>> = {
  "viewer.hello": () => [{ clientKind: "browser", protocolVersions: [1] }],
  "health.use": () => [{}],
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
  "request.show": ({ requestId }) => [{ requestId }],
  "receipt.get": ({ issue: one }) => [{ workId: one, receiptId: "r1" }],
  "thread.get": ({ pull }) => [{ workId: pull, threadId: "t1" }],
};

type Contract = Exclude<ListenerRoute, { audience: "native" }>;
type Headers = Readonly<Record<string, Record<string, string>>>;

/** Every route a viewer reaches, on both listeners. */
const ROUTES = (["feed", "auth"] as const).flatMap((listener) =>
  mountedRoutes(listener).flatMap(({ path, method, route }) =>
    route.audience === "native" ? [] : [{ listener, path, method, route }],
  ),
);

/** One viewer in every way they reach a listener, and where each has read to. */
async function signedIn(hub: TestHub, person: string) {
  const proof = {
    "x-jig-front-secret": FRONT_SECRET,
    "x-jig-viewer": `${person}@example.com`,
  };
  const inBrowser = await browser(hub, proof);
  const token = async (tokenClass: string) => {
    const issued = await tokens(
      hub,
      inBrowser,
      "issue",
      issue(tokenClass, { tokenClass, capabilities: RIGHTS }),
    );
    assert.equal(issued.status, 200, JSON.stringify(issued));
    return bearer(issued.payload.token);
  };
  const session = await hub.viewers.openSession(
    `front:${person}:40example.com`,
  );
  const cookie = { Cookie: `__Host-jig_session=${session.token}` };
  const me = await ask(hub, "auth", "/auth/me", cookie);
  const shown = { "X-Jig-Shown-Occurrence": "1", "Sec-CH-UA-Mobile": "?0" };
  const cli = { ...(await token("human-cli")), ...shown };
  const headers: Headers = {
    "feed browser": { ...inBrowser, ...shown },
    "feed cli": cli,
    "auth cli": cli,
    "feed mcp": { ...(await token("human-mcp")), ...shown },
    "auth browser": {
      ...cookie,
      ...shown,
      Origin: inBrowser.Origin,
      "X-Jig-Csrf": me.payload.csrfToken,
    },
  };
  return { hub, headers, cursors: {} as Record<string, string> };
}
type Viewer = Awaited<ReturnType<typeof signedIn>>;

type Route = (typeof ROUTES)[number];
const wayOf = ({ listener, route }: Route) => `${listener} ${route.audience}`;

/** Send one message as this viewer. */
async function send(viewer: Viewer, at: Route, payload: object) {
  const { listener, path, method, route } = at;
  const { name, tool: mcpTool, contract } = route as Contract;
  const message = { ...frame(name, payload), v: contract.version };
  const response = await fetch(
    `${viewer.hub.listeners[listener]?.origin}${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...viewer.headers[wayOf(at)],
      },
      body: JSON.stringify(mcpTool ? tool(mcpTool, message) : message),
    },
  );
  const body = await response.text();
  return {
    status: response.status,
    body,
    headers: JSON.stringify([...response.headers]),
  };
}

/** Keep where this viewer has read the changes to, in each way. */
async function readToHere(viewer: Viewer) {
  for (const at of ROUTES)
    if (at.route.name === "viewer.snapshot") {
      const { status, body } = await send(viewer, at, { views: ["work"] });
      const cursor = /"cursor\\?":\\?"([^"\\]+)/.exec(body)?.[1];
      assert(status === 200 && cursor, body);
      viewer.cursors[wayOf(at)] = cursor;
    }
}

/** A Hub on which much or nothing happened to the hidden work. */
async function openHidden(fleetScope: "none" | "all", busy: boolean) {
  const scratch = enrollmentScratch();
  const hub = await openWork(scratch, {
    workDiff: async () => ({
      files: [{ path: FACTS.file, binary: false, hunk: "+canary" }],
      truncated: false,
    }),
  });
  const now = scratch.clock.now();
  const grant = {
    ...terms,
    capabilities: [...RIGHTS, "work.merge"],
    forgeLogin: "someone",
    fleetScope,
  } as const;
  await hub.admin.allowViewer(grant);
  await hub.admin.allowViewer({
    ...grant,
    viewer: "front:olga@example.com",
    forgeLogin: "olga-github",
    repositories: [SECRETS.repoId],
    fleetScope: "all",
  });
  const alice = await signedIn(hub, "alice");
  const olga = await signedIn(hub, "olga");
  await readToHere(alice);
  await readToHere(olga);
  const runner = await enrollHost(hub, scratch, [SECRETS.repoId]);
  if (!busy)
    return { scratch, hub, alice, olga, named: ABSENT, host: runner.hostId };
  await keepIssue(hub, HIDDEN, now - MINUTE / 2, { title: FACTS.issueTitle });
  await keepPull(hub, now - MINUTE, undefined, {
    repository: SECRETS,
    facts: { prNumber: 9, title: FACTS.pullTitle, author: FACTS.author },
  });
  await keepPull(hub, now - MINUTE, undefined, {
    repository: SECRETS,
    facts: {
      prNumber: 10,
      title: "Merged before",
      state: "merged",
      landed: {
        eventId: "landed",
        revision: 1,
        occurredAtMs: now - 2 * MINUTE,
        beforeSha: "b".repeat(40),
        afterSha: "a".repeat(40),
      },
    },
  });
  const { attempt } = await claimItem(
    hub,
    scratch,
    runner,
    HIDDEN,
    "hidden-offer",
    LEASE,
    1,
    "canary-branch",
    SECRETS.repositoryId,
  );
  const escalated = await escalatePush(
    hub,
    scratch,
    runner,
    HIDDEN,
    attempt,
    LEASE,
    "hidden",
    "canary-branch",
    SECRETS.repoId,
  );
  // The hidden work also has a hold and a message.
  const about = { workId: HIDDEN, expectedEvidenceRevision: 1 };
  const feed = (path: string, kind: string, payload: object) =>
    ask(
      hub,
      "feed",
      path,
      olga.headers["feed cli"] ?? {},
      frame(kind, payload),
    );
  const held = await feed("/feed/requests/hold", "work.hold", {
    ...about,
    idempotencyKey: "hold",
    reason: FACTS.hold,
  });
  assert.equal(held.status, 200, JSON.stringify(held));
  const { requestId } = held.payload as unknown as { requestId: string };
  const posted = await feed("/feed/inbox", "inbox.post", {
    repoId: SECRETS.repoId,
    workId: HIDDEN,
    kind: "message",
    text: FACTS.message,
    idempotencyKey: "post",
  });
  assert.equal(posted.status, 200, JSON.stringify(posted));
  const named: typeof ABSENT = {
    issue: HIDDEN,
    pull: `pull:${FORGE}:${SECRETS.repositoryId}:9`,
    repository: SECRETS.repoId,
    requestId,
    holdId: holdNamed(requestId),
    inboxId: escalated.inboxItemId,
  };
  return { scratch, hub, alice, olga, named, host: runner.hostId };
}

const ORDER = Object.keys(ASKS);

/** Every message this table has for the routes, in the table's order: a write
 * changes what a later read shows. */
const asked = (named: typeof ABSENT, viewer: Viewer) =>
  ROUTES.filter(({ route }) => !OWN.has(route.name))
    .toSorted(
      (a, b) => ORDER.indexOf(a.route.name) - ORDER.indexOf(b.route.name),
    )
    .flatMap((at) => {
      const payloads = ASKS[at.route.name];
      assert(payloads, `${at.route.name} has no question about hidden work`);
      const cursor = viewer.cursors[wayOf(at)] ?? "";
      return payloads({ ...named, cursor }).map((payload, index) => ({
        at,
        payload,
        label: `${wayOf(at)} ${at.route.name} ${index}`,
      }));
    });

/** A reply without what is new in every reply and without the names. A list
 * of tokens has them in the order of their random ids. */
function shape(body: string, named: typeof ABSENT, host: string) {
  let text = body.replaceAll("\\", "").replaceAll(host, "<host>");
  for (const [key, value] of Object.entries(named))
    text = text.replaceAll(value, `<${key}>`);
  return (
    text
      .replace(
        /"(id|traceId|cursor|token|tokenId|csrfToken|scopeDigest|incarnation|tokenClass)":"[^"]*"/g,
        '"$1":"-"',
      )
      // Who may read the fleet sees how busy a machine is, but not with what.
      .replace(/"(activeAttemptCount|unresolvedEffectCount)":\d+/g, '"$1":0')
  );
}

/** How many rows each table has. */
function rows({ config }: TestHub) {
  using db = new Database(config.databasePath, { readonly: true });
  return Object.fromEntries(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => [
        name,
        db.query(`SELECT count(*) AS n FROM "${name}"`).get(),
      ]),
  );
}

async function sweep(
  viewer: Viewer,
  names: typeof ABSENT,
): Promise<Map<string, Awaited<ReturnType<typeof send>> & { sent: string }>> {
  const told = new Map();
  for (const { at, payload, label } of asked(names, viewer))
    told.set(label, {
      ...(await send(viewer, at, payload)),
      sent: JSON.stringify(payload),
    });
  return told;
}

for (const fleetScope of ["none", "all"] as const)
  test(`no viewer route tells of hidden work, fleet ${fleetScope}`, async () => {
    const busy = await openHidden(fleetScope, true);
    const quiet = await openHidden(fleetScope, false);
    const before = rows(busy.hub);
    const told = await sweep(busy.alice, busy.named);
    const absent = await sweep(busy.alice, ABSENT);
    const untouched = await sweep(quiet.alice, busy.named);
    const written = rows(busy.hub);
    const problems: string[] = [];
    const secrets = [
      ...Object.values(FACTS),
      busy.named.requestId,
      busy.named.holdId,
      busy.named.inboxId,
      HIDDEN,
      busy.named.pull,
      ...(fleetScope === "none" ? [busy.host] : []),
    ];
    for (const [label, { status, body, headers, sent }] of told) {
      for (const secret of secrets)
        if (!sent.includes(secret) && `${headers}${body}`.includes(secret))
          problems.push(`${label} tells "${secret}"`);
      const mine = `${status} ${shape(body, busy.named, busy.host)}`;
      for (const [other, names, host, of] of [
        [absent, ABSENT, busy.host, "work that does not exist"],
        [untouched, busy.named, quiet.host, "work to which nothing happened"],
      ] as const) {
        const reply = other.get(label);
        assert(reply);
        const theirs = `${reply.status} ${shape(reply.body, names, host)}`;
        if (mine !== theirs)
          problems.push(`${label} differs from ${of}:\n${mine}\n${theirs}`);
      }
    }
    expect(problems).toEqual([]);
    expect(written).toEqual(before);

    // The same questions do tell it to a person who may read that repository.
    // Nobody is told a hold's reason or the request that placed it.
    const shown = [...(await sweep(busy.olga, busy.named))];
    const everything = shown.map(([, { body }]) => body).join("\n");
    expect(secrets.filter((secret) => !everything.includes(secret))).toEqual([
      FACTS.hold,
      busy.named.requestId,
    ]);
    const answered = new Set(
      shown
        .filter(
          ([, { status, body }]) =>
            ![401, 404].includes(status) && !body.includes('"outside-scope"'),
        )
        .map(([label]) => label.split(" ")[2]),
    );
    expect(ORDER.filter((name) => !answered.has(name)).toSorted()).toEqual(
      UNANSWERED,
    );
    await busy.hub[Symbol.asyncDispose]();
    await quiet.hub[Symbol.asyncDispose]();
    busy.scratch[Symbol.dispose]();
    quiet.scratch[Symbol.dispose]();
  }, 30_000);
