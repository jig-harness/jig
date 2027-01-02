// Scope: that no viewer operation of a whole Hub tells anything about a
// repository outside the viewer's grant. Every route that is mounted for the
// browser, the command line and MCP is asked about hidden work by its true
// names, and answers as it does about work that does not exist, and as a Hub
// does on which nothing happened to that work. A new route has to be added
// here before this passes.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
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
import {
  ABSENT,
  kept,
  messageFor,
  questionsAbout,
  type Route,
  ROUTES,
  wayOf,
} from "./hub-viewer-questions.ts";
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

/** What only the hidden repository's work says. */
const FACTS = {
  repository: SECRETS.repoId,
  issueTitle: "Canary of the hidden issue",
  pullTitle: "Canary of the hidden pull request",
  author: "canary-author",
  message: "Canary of the hidden message",
  holdReason: "Canary of the hidden hold",
  file: "canary/hidden.ts",
};

/** Routes that take or tell nothing but the caller's own session or device. */
const OWN = new Set([
  "auth.session.manage",
  "health.check",
  "push.subscribe",
  "push.unsubscribe",
]);

const ROW = "repository,issueTitle,pullTitle,author,hold";
const UNSERVED = "404 not-found";

/** What a person who may read the hidden repository is told on each question:
 * the status, and the facts or the refusal. This Hub answers some to nobody:
 * it does not serve them, or has nothing of the kind to show. */
const TOLD: Readonly<Record<string, string>> = {
  "viewer.hello 0": "200",
  "api.describe 0": "200",
  "hub.version 0": "200",
  // This person may not export. hub-export.test.ts has who may.
  "export.start 0": "403 outside-scope",
  "export.start 1": "403 outside-scope",
  "export.page 0": "403 outside-scope",
  "health.use 0": "200",
  "health.caching 0": "200",
  "health.stall 0": UNSERVED,
  "health.totals 0": "200 repository",
  "health.deliveries 0": "200 repository",
  "priorities.status 0": UNSERVED,
  "rollout.status 0": UNSERVED,
  "host.capacity 0": "200 host",
  "push.config 0": "200",
  "viewer.token.list 0": "200 repository",
  "viewer.token.issue 0": "200 repository",
  "viewer.token.refresh 0": UNSERVED,
  "viewer.token.revoke 0": UNSERVED,
  "viewer.snapshot 0": `200 ${ROW},question,host`,
  "viewer.snapshot 1": `200 ${ROW},question,host`,
  "viewer.changes 0": `200 ${ROW},host`,
  "work.list 0": `200 ${ROW},host`,
  "work.list 1": `200 ${ROW},host`,
  "work.list 2": "200",
  "work.show 0": "200 repository,issueTitle,hold,host",
  "work.show 1": "200 repository,pullTitle,author",
  "work.diff 0": "200 file",
  "work.rounds 0": "200 repository",
  "work.publication.show 0": UNSERVED,
  "work.publication.decide 0": UNSERVED,
  "work.answer 0": "409 stale-revision",
  "work.dispatch 0": UNSERVED,
  "work.hold 0": "200",
  "work.retry 0": "409 work-stopped",
  "work.release 0": "200",
  "work.stop 0": "200",
  "merge.show 0": "200 repository,pullTitle",
  "merge.wish 0": "403 effect-forbidden",
  "merge.withdraw 0": UNSERVED,
  "inbox.list 0": "200 repository,message",
  "inbox.post 0": "200",
  "write.check 0": "200 repository",
  "write.settle 0": "503 dependency-unavailable",
  "request.show 0": UNSERVED,
  "receipt.get 0": UNSERVED,
  "thread.get 0": UNSERVED,
  "working-set 0": "200",
  "working-set 1": "200 repository",
  "teams.list 0": "200",
  "teams.create 0": "403 outside-scope",
  "teams.replace 0": "403 outside-scope",
  "teams.remove 0": "403 outside-scope",
  "teams.history 0": "403 outside-scope",
  // This person has no topic. hub-topic-own.test.ts has who has.
  "topic.own 0": "200",
  "topic.list 0": "200",
  "topic.page 0": UNSERVED,
  "topic.question 0": UNSERVED,
  "topic.archive 0": UNSERVED,
  // Neither is a token for an agent. hub-topic-access.test.ts has those.
  "topic.read 0": "403 outside-scope",
  "topic.read 1": "403 outside-scope",
  "topic.wait 0": "403 outside-scope",
  "topic.write 0": "403 outside-scope",
  "topic.write 1": "403 outside-scope",
  "decision.ask 0": "403 outside-scope",
  "task.write 0": "403 outside-scope",
  // Nobody asked them anything. hub-decision-answers.test.ts has who was asked.
  "decision.list 0": "200",
  "decision.list 1": UNSERVED,
  "decision.answer 0": UNSERVED,
  "decision.tell 0": UNSERVED,
  "decision.tell 1": UNSERVED,
  "decision.later 0": UNSERVED,
  // Nor handed them a task. hub-tasks.test.ts has who was.
  "task.list 0": "200",
  "task.list 1": UNSERVED,
  "task.done 0": UNSERVED,
  "task.tell 0": UNSERVED,
};

/** Where one way differs: a token starts no session and issues no token, and
 * the browser used its key for a token already. */
const TOLD_IN_ONE_WAY: Readonly<Record<string, string>> = {
  "feed cli viewer.hello 0": "403 outside-scope",
  "feed cli viewer.token.issue 0": "403 outside-scope",
  "feed cli viewer.token.refresh 0": "403 outside-scope",
  "auth browser viewer.token.issue 0": "409 key-reused",
  "auth browser working-set 0": "200 repository",
  "auth browser working-set 1": "409 stale-revision",
};
/** The listener for signing in takes no token at all. */
const NO_TOKENS = "401 unauthorized";

type Headers = Readonly<Record<string, Record<string, string>>>;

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

/** Send one message as this viewer. */
async function send(viewer: Viewer, at: Route, payload: object) {
  const { listener, path, method } = at;
  const response = await fetch(
    `${viewer.hub.listeners[listener]?.origin}${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...viewer.headers[wayOf(at)],
      },
      body: JSON.stringify(messageFor(at, payload)),
    },
  );
  const body = await response.text();
  return {
    status: response.status,
    body,
    // The length follows the names in the body, which is compared itself.
    headers: JSON.stringify(
      [...response.headers].filter(
        ([name]) => name !== "date" && name !== "content-length",
      ),
    ),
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
  const runner = await enrollHost(hub, scratch, [SECRETS.repoId]);
  const alice = await signedIn(hub, "alice");
  const olga = await signedIn(hub, "olga");
  await readToHere(alice);
  await readToHere(olga);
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
    reason: FACTS.holdReason,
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

const asked = (named: typeof ABSENT, viewer: Viewer) =>
  questionsAbout(
    named,
    viewer.cursors,
    ROUTES.filter(({ route }) => !OWN.has(route.name)),
  );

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
    const before = kept(busy.hub);
    const told = await sweep(busy.alice, busy.named);
    const absent = await sweep(busy.alice, ABSENT);
    const untouched = await sweep(quiet.alice, busy.named);
    const after = kept(busy.hub);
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
      const mine = `${status} ${headers} ${shape(body, busy.named, busy.host)}`;
      for (const [other, names, host, of] of [
        [absent, ABSENT, busy.host, "work that does not exist"],
        [untouched, busy.named, quiet.host, "work to which nothing happened"],
      ] as const) {
        const reply = other.get(label);
        assert(reply);
        const theirs = `${reply.status} ${reply.headers} ${shape(reply.body, names, host)}`;
        if (mine !== theirs)
          problems.push(`${label} differs from ${of}:\n${mine}\n${theirs}`);
      }
    }
    expect(problems).toEqual([]);
    expect(after).toEqual(before);

    // The same questions do tell it to a person who may read that repository.
    // Nobody is told a hold's reason or the request that placed it.
    const facts = {
      ...FACTS,
      hold: busy.named.holdId,
      request: busy.named.requestId,
      question: busy.named.inboxId,
      host: busy.host,
    };
    const shown = await sweep(busy.olga, busy.named);
    const expected: Record<string, string> = {};
    const actual: Record<string, string> = {};
    for (const [label, { status, body }] of shown) {
      const [listener, audience, ...question] = label.split(" ");
      expected[label] =
        listener === "auth" && audience === "cli"
          ? NO_TOKENS
          : (TOLD_IN_ONE_WAY[label] ?? TOLD[question.join(" ")] ?? "?");
      const code = /"code":"([^"]+)"/.exec(body.replaceAll("\\", ""))?.[1];
      const told = Object.entries(facts)
        .filter(([, fact]) => body.includes(fact))
        .map(([name]) => name);
      actual[label] = `${status} ${status === 200 ? told.join() : code}`.trim();
    }
    expect(actual).toEqual(expected);
    await busy.hub[Symbol.asyncDispose]();
    await quiet.hub[Symbol.asyncDispose]();
    busy.scratch[Symbol.dispose]();
    quiet.scratch[Symbol.dispose]();
  }, 30_000);
