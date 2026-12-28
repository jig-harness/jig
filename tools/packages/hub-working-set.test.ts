// Scope: a person keeps their choice of repositories on the Hub, over its real
// listeners: devices, people and restarts, rights before the choice, renames,
// what is refused, and that the Hub's own lists never look at it.
import { expect, test } from "bun:test";
import {
  isWorkingSetReply,
  MAX_WORKING_SET_BYTES,
  MAX_WORKING_SET_REPOS,
  WORKING_SET_PATH,
} from "../../packages/protocol/src/working-set.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  openHub,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  asAlice,
  bearer,
  browser,
  frame,
  issue,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { FORGE, keepPull, MINUTE, storeWork } from "./hub-work-fixture.ts";

const WIDGETS = { repositoryId: "12345", repoId: "sample/widgets" };
const OTHER = { repositoryId: "67890", repoId: "sample/other" };
const BOTH = [WIDGETS, OTHER];
const asBob = { ...asAlice, "x-jig-viewer": "bob@example.com" };
type Headers = Record<string, string>;

async function send(
  hub: TestHub,
  headers: Headers,
  path: string,
  message: object,
  listener: "feed" | "auth" = "feed",
) {
  const response = await fetch(`${hub.listeners[listener]?.origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  const body = JSON.parse(text) as Record<string, unknown>;
  const said = (body.payload ?? body) as Record<string, unknown>;
  return { status: response.status, text, body, said };
}

const choice = (
  hub: TestHub,
  headers: Headers,
  payload: object = {},
  listener?: "auth",
) =>
  send(hub, headers, WORKING_SET_PATH, frame("working-set", payload), listener);
const choose = (
  hub: TestHub,
  headers: Headers,
  repositories: readonly string[] | null,
  expectedRevision: number,
) => choice(hub, headers, { repositories, expectedRevision });

async function listed(hub: TestHub, headers: Headers, repoIds?: string[]) {
  const { status, said } = await send(
    hub,
    headers,
    "/feed/work/list",
    frame("work.list", {
      filter: { group: "pulls", ...(repoIds && { repoIds }) },
      limit: 50,
    }),
  );
  expect(status).toBe(200);
  return (said.items as { repoId: string }[])
    .map(({ repoId }) => repoId)
    .sort();
}

const allow = (
  hub: TestHub,
  repositories: readonly { readonly repoId: string }[],
  viewer: string = terms.viewer,
) =>
  hub.admin.allowViewer({
    ...terms,
    viewer,
    repositories: repositories.map(({ repoId }) => repoId),
  });

/** A Hub with one pull request in each repository, which Alice may read. */
async function openChoice(
  scratch: ReturnType<typeof enrollmentScratch>,
  repositories: readonly (typeof WIDGETS)[] = BOTH,
  options: Parameters<typeof openHub>[2] = {},
) {
  const hub = await openHub(scratch, "choice", { repositories, ...options });
  await allow(hub, repositories);
  return hub;
}

async function keepPulls(hub: TestHub, now: number) {
  await hub.hub.addPartition(trackerPartition(FORGE));
  for (const [index, repository] of BOTH.entries()) {
    await hub.hub.addPartition(repoPartition(FORGE, repository.repositoryId));
    await keepPull(hub, now - MINUTE, undefined, {
      repository,
      facts: { prNumber: index + 1 },
    });
  }
}

test("a choice follows the person to each device and past a restart, and no list of the Hub looks at it", async () => {
  using scratch = enrollmentScratch();
  {
    await using hub = await openChoice(scratch);
    await allow(hub, BOTH, "front:bob@example.com");
    await keepPulls(hub, scratch.clock.now());
    const alice = await browser(hub);
    const first = await choice(hub, alice);
    expect(isWorkingSetReply(first.body)).toBe(true);
    expect(first.said).toEqual({ repositories: null, revision: 0 });
    const saved = await choose(hub, alice, ["Sample/Widgets"], 0);
    expect(saved.said).toEqual({
      repositories: [WIDGETS.repoId],
      revision: 1,
    });
    // A page that knows no choice goes on as before; the other asks by name.
    expect(await listed(hub, alice)).toEqual([OTHER.repoId, WIDGETS.repoId]);
    expect(await listed(hub, alice, [WIDGETS.repoId])).toEqual([
      WIDGETS.repoId,
    ]);
    const { write } = await signIn(hub);
    expect((await choice(hub, write, {}, "auth")).said).toEqual(saved.said);
    expect((await choice(hub, await browser(hub, asBob))).said).toEqual(
      first.said,
    );
    expect(await choose(hub, alice, null, 0)).toMatchObject({
      status: 409,
      said: { code: "stale-revision" },
    });
  }
  await using again = await openChoice(scratch);
  expect((await choice(again, await browser(again))).said).toEqual({
    repositories: [WIDGETS.repoId],
    revision: 1,
  });
});

test("rights come before the choice, and a hidden repository is like one that is not there", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openChoice(scratch);
  await keepPulls(hub, scratch.clock.now());
  await allow(hub, [WIDGETS], "front:bob@example.com");
  const saved = await choose(hub, await browser(hub), [OTHER.repoId], 0);
  expect(saved.status).toBe(200);
  await allow(hub, [WIDGETS]);
  const alice = await browser(hub);
  const lost = await choice(hub, alice);
  expect(lost.said).toEqual({ repositories: [], revision: 1 });
  expect(lost.text).not.toContain(OTHER.repoId);
  // A page that still names the lost one goes on with what is left.
  const named = [WIDGETS.repoId, OTHER.repoId];
  expect(await listed(hub, alice, named)).toEqual([WIDGETS.repoId]);
  await allow(hub, BOTH);
  expect((await choice(hub, await browser(hub))).said).toEqual(saved.said);

  const bob = await browser(hub, asBob);
  const hidden = await choose(hub, bob, [OTHER.repoId], 0);
  const absent = await choose(hub, bob, ["sample/nowhere"], 0);
  expect(hidden).toMatchObject({
    status: 403,
    said: { code: "outside-scope" },
  });
  expect([hidden.status, hidden.said]).toEqual([absent.status, absent.said]);
  expect(hidden.text).not.toContain(OTHER.repoId);
  expect((await choice(hub, bob)).said.revision).toBe(0);
});

test("a choice follows a rename and never means a new repository under the old name", async () => {
  using scratch = enrollmentScratch();
  {
    await using hub = await openChoice(scratch);
    const alice = await browser(hub);
    expect((await choose(hub, alice, [WIDGETS.repoId], 0)).status).toBe(200);
  }
  await using hub = await openChoice(scratch, [
    { repositoryId: WIDGETS.repositoryId, repoId: "sample/gadgets" },
    { repositoryId: "54321", repoId: WIDGETS.repoId },
  ]);
  expect((await choice(hub, await browser(hub))).said).toEqual({
    repositories: ["sample/gadgets"],
    revision: 1,
  });
});

test("only a person in a browser keeps a choice, and only of a fair size", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openChoice(scratch);
  const alice = await browser(hub);
  const issued = await tokens(hub, alice, "issue", issue("agent"));
  for (const payload of [{}, { repositories: null, expectedRevision: 0 }])
    expect(
      await choice(hub, bearer(issued.payload.token), payload),
    ).toMatchObject({ status: 403, said: { code: "outside-scope" } });
  expect(await choose(hub, { ...asAlice }, null, 0)).toMatchObject({
    status: 403,
    said: { code: "csrf-failed" },
  });
  const names = Array.from(
    { length: MAX_WORKING_SET_REPOS + 1 },
    (_, i) => `${"o".repeat(100)}/${String(i).padStart(100, "r")}`,
  );
  // As many as may be chosen fit, however long their names are.
  expect((await choose(hub, alice, names.slice(1), 0)).status).toBe(403);
  expect((await choose(hub, alice, names, 0)).status).toBe(400);
  const long = "x".repeat(MAX_WORKING_SET_BYTES);
  expect((await choose(hub, alice, [long], 0)).status).toBe(413);
  for (const payload of [{ repositories: null }, { expectedRevision: 0 }])
    expect((await choice(hub, alice, payload)).status).toBe(400);
});

test("a person saves as often in a minute as they may read, and another goes on", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openChoice(scratch);
  await allow(hub, BOTH, "front:bob@example.com");
  const alice = await browser(hub);
  const answers = new Map<number, number>();
  for (let i = 0; i < 250; i += 1) {
    const { status } = await choose(hub, alice, i % 2 ? [] : null, i);
    answers.set(status, (answers.get(status) ?? 0) + 1);
  }
  expect([...answers]).toEqual([
    [200, 240],
    [429, 10],
  ]);
  expect((await choice(hub, await browser(hub, asBob))).status).toBe(200);
  scratch.advance(MINUTE);
  expect((await choice(hub, alice)).said.revision).toBe(240);
});

test("a Hub that may not decide keeps no new choice, and one that lost its place reads none", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openChoice(scratch);
  const alice = await browser(hub);
  const until = scratch.clock.now() + MINUTE;
  storeWork(hub, (db) => {
    db.run(`UPDATE instance_root SET quarantine_until=${until}`);
  });
  expect(await choose(hub, alice, [], 0)).toMatchObject({
    status: 503,
    said: { code: "quarantine-active" },
  });
  expect((await choice(hub, alice)).said).toEqual({
    repositories: null,
    revision: 0,
  });
  hub.hub.ready = async () => false;
  expect(await choice(hub, alice)).toMatchObject({
    status: 503,
    said: { code: "recovery-paused" },
  });
});

test("a right that ends while the Hub decides ends the request", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openChoice(scratch);
  const alice = await browser(hub);
  const save = hub.hub.setViewerWorkingSet;
  hub.hub.setViewerWorkingSet = async (choice) => {
    await allow(hub, [WIDGETS]);
    return await save(choice);
  };
  const changed = { status: 403, said: { code: "grant-changed" } };
  expect(await choose(hub, alice, [OTHER.repoId], 0)).toMatchObject(changed);
  const again = await browser(hub);
  expect((await choice(hub, again)).said.revision).toBe(0);
  // Kept, but the right ends before the answer: it names nothing.
  await allow(hub, BOTH);
  hub.hub.setViewerWorkingSet = async (choice) => {
    const saved = await save(choice);
    await allow(hub, [WIDGETS]);
    return saved;
  };
  const both = await browser(hub);
  const told = await choose(hub, both, [OTHER.repoId], 0);
  expect(told).toMatchObject(changed);
  expect(told.text).not.toContain(OTHER.repoId);
  const last = await browser(hub);
  const { ready } = hub.hub;
  hub.hub.ready = async () => {
    await allow(hub, [OTHER]);
    return await ready();
  };
  const late = await choice(hub, last);
  expect(late.status).not.toBe(200);
  expect(late.text).not.toContain(WIDGETS.repoId);
});
