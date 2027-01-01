// Scope: what the dispatcher's Jira client gives an agent to read of an issue:
// which comments, in which order, and that a part of them is never taken for
// the whole.
import { expect, test } from "bun:test";
import { jiraClient } from "../../packages/dispatcher/src/publisher/jira.ts";
import {
  JiraRateLimited,
  Unanswered,
} from "../../packages/dispatcher/src/publisher/problem.ts";
import { pickupText } from "../../packages/dispatcher/src/publisher/description-notice.ts";
import type { PublicationClaim } from "../../packages/dispatcher/src/publisher/proposal.ts";
import * as F from "./hub-jira-fixture.ts";
import {
  openSite,
  ownComment,
  REPO,
  settingsFor,
} from "./jira-claim-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";

const T0 = 1_766_000_000_000;
const ISSUE = "20001";
const FIELDS = {
  project: { id: F.PROJECT_ID },
  summary: "x",
  status: { id: "1", name: "To Do", statusCategory: { key: "new" } },
  assignee: null,
  labels: [],
  updated: F.jiraTime(T0),
};
const document = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** A site with one issue. `list` has the numbers of its comments, the oldest
 * first; a comment's number is also its time and its text. */
function site(
  list: number[],
  {
    size = 100,
    onPage = () => undefined,
  }: {
    readonly size?: number;
    /** Runs before each page; it can answer in Jira's place. */
    readonly onPage?: (count: number) => Response | undefined;
  } = {},
) {
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams, search } = new URL(request.url);
      if (!pathname.endsWith("/comment"))
        return Response.json({ id: ISSUE, key: "PROJ-1", fields: FIELDS });
      asked.push(search);
      const answer = onPage(asked.length);
      if (answer) return answer;
      const isNewestFirst = searchParams.get("orderBy") === "-created";
      const rows = isNewestFirst ? list.toReversed() : list;
      const startAt = Number(searchParams.get("startAt"));
      const comments = rows.slice(startAt, startAt + size).map((one) => ({
        id: String(one),
        author: { accountId: "person-1", displayName: "Robin" },
        created: F.jiraTime(T0 + one),
        body: document(String(one)),
      }));
      return Response.json({ startAt, total: rows.length, comments });
    },
  });
  const base = `${server.url.origin}/ex/jira/${F.CLOUD_ID}`;
  const client = jiraClient({ base, accountId: "hub" }, () => F.JIRA_TOKEN);
  return {
    asked,
    client,
    async read(asks: Parameters<typeof client.readText>[2] = { most: 50 }) {
      const text = await client.readText(F.PROJECT_ID, ISSUE, asks);
      return text.comments.map((comment) => Number(comment.text));
    },
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}
const upTo = (last: number, first = 1) =>
  Array.from({ length: last - first + 1 }, (_, at) => first + at);

test("the newest comments come from one page, however many there are", async () => {
  // More than a list is read to its end for.
  await using jira = site(upTo(12_000));
  expect(await jira.read()).toEqual(upTo(12_000, 11_951));
  expect(jira.asked).toEqual(["?orderBy=-created&startAt=0&maxResults=100"]);
  await using few = site(upTo(3));
  expect(await few.read()).toEqual([1, 2, 3]);
  await using none = site([]);
  expect(await none.read()).toEqual([]);
  expect(none.asked).toHaveLength(1);
  expect(await few.read({ most: 0 })).toEqual([]);
  expect(few.asked).toHaveLength(1);
});

test("what is not wanted takes no place", async () => {
  await using jira = site(upTo(200));
  const wants = ({ text }: { readonly text: string }) => Number(text) % 4 === 0;
  const found = await jira.read({ most: 50, wants });
  expect(found).toEqual(upTo(50).map((one) => one * 4));
  expect(jira.asked).toHaveLength(2);
});

test("a site that gives one comment at a time is read on", async () => {
  await using jira = site(upTo(60), { size: 1 });
  expect(await jira.read()).toEqual(upTo(60, 11));
  await using few = site(upTo(4), { size: 1 });
  expect(await few.read()).toEqual(upTo(4));
});

test("a comment without a readable time or text is left out, and takes no place", async () => {
  const row = (id: number, change: object = {}) => ({
    ...{ id: String(id), created: F.jiraTime(T0 + id) },
    ...{ body: document(String(id)), ...change },
  });
  const comments = [row(4), row(3, { created: "x" }), row(2, { body: 7 })];
  await using jira = site([], {
    onPage: () =>
      said({ startAt: 0, total: 4, comments: [...comments, row(1)] }),
  });
  expect(await jira.read({ most: 2 })).toEqual([1, 4]);
});

test("a blank comment takes no place", async () => {
  await using jira = site([], {
    onPage: () =>
      said({
        ...{ startAt: 0, total: 60 },
        comments: upTo(60).map((one) => ({
          ...{ id: String(100 - one), created: F.jiraTime(T0 - one) },
          body: document(one <= 50 ? " \n" : String(one)),
        })),
      }),
  });
  expect(await jira.read()).toEqual(upTo(60, 51).toReversed());
});

test("a list with a comment that has no number is no text, at any page", async () => {
  for (const nth of [1, 2]) {
    await using jira = site(upTo(119), {
      size: 20,
      onPage: (count) =>
        count === nth
          ? said({
              ...{ startAt: nth === 1 ? 0 : 19, total: 119 },
              comments: [
                { created: F.jiraTime(T0), body: document("1") },
                { id: "2", created: F.jiraTime(T0), body: document("2") },
              ],
            })
          : undefined,
    });
    await expect(jira.read()).rejects.toBeInstanceOf(Unanswered);
  }
});

test("comments of the same moment stand in the order of their numbers", async () => {
  const row = (id: number, at: number) => ({
    ...{ id: String(id), created: F.jiraTime(T0 + at) },
    body: document(String(id)),
  });
  // One that was brought in from elsewhere has a high number and an old time.
  for (const same of [
    [row(9, 5), row(10, 5)],
    [row(10, 5), row(9, 5)],
  ]) {
    const comments = [...same, row(11, 1)];
    await using jira = site([], {
      onPage: () => said({ startAt: 0, total: 3, comments }),
    });
    expect(await jira.read()).toEqual([11, 9, 10]);
  }
});

test("the text of a draft asks for no comments, so none can keep it waiting", async () => {
  await using open = openSite();
  await ownComment(open, "Hello");
  await using host = publisherScratch();
  const settings = settingsFor(open.jira.url, host.root);
  open.jira.requests.length = 0;
  const claim = {
    ...{ workId: `issue:${F.JIRA_INSTANCE}:${F.PROJECT_ID}:${ISSUE}` },
    ...{ attempt: 1, repo: REPO },
  } as PublicationClaim;
  const { signal } = new AbortController();
  const draft = { title: "Fix the queue", body: "It drops nothing now." };
  expect(
    await pickupText(settings, { claim, description: "", signal }, draft),
  ).toEqual({ title: expect.stringContaining("PROJ-1"), body: draft.body });
  expect(open.asked()).toEqual([`GET ${ISSUE}`]);
});

const said = (body: object, status = 200, headers = {}) =>
  Response.json(body, { status, headers });
test.each([
  ["silent", () => said({}, 503)],
  ["cut off", () => new Response('{"startAt":')],
  ["without its rows", () => said({ startAt: 19, total: 119 })],
  ["another page", () => said({ startAt: 0, total: 119, comments: [] })],
  ["empty too early", () => said({ startAt: 19, total: 119, comments: [] })],
] as const)("a later page that is %s leaves no text", async (_, answer) => {
  for (const nth of [1, 2, 3]) {
    await using jira = site(upTo(119), {
      size: 20,
      onPage: (count) => (count === nth ? answer() : undefined),
    });
    await expect(jira.read()).rejects.toBeInstanceOf(Unanswered);
    expect(jira.asked).toHaveLength(nth);
    // The next read is whole.
    expect(await jira.read()).toEqual(upTo(119, 70));
  }
});

test("a spent quota at a later page keeps its wait", async () => {
  await using jira = site(upTo(119), {
    size: 20,
    onPage: (count) =>
      count === 2 ? said({}, 429, { "Retry-After": "7" }) : undefined,
  });
  const error = await jira.read().catch((one: unknown) => one);
  expect(error).toBeInstanceOf(JiraRateLimited);
  expect(error).toMatchObject({ retryAfterMs: 7_000 });
});

test("a list that never gets further is no text", async () => {
  await using jira = site(upTo(119), { size: 100 });
  await expect(jira.read({ most: 50, wants: () => false })).resolves.toEqual(
    [],
  );
  await using endless = site([], {
    onPage: (count) =>
      said({
        ...{ startAt: count - 1, total: 1_000_000 },
        comments: [{ id: "1", created: F.jiraTime(T0), body: document("1") }],
      }),
  });
  await expect(endless.read()).rejects.toBeInstanceOf(Unanswered);
  expect(endless.asked).toHaveLength(100);
});

test("a list that only moved while it was read is used, without a gap or a double", async () => {
  const list = upTo(119);
  // Between the pages somebody writes a comment, and somebody deletes one that
  // was read already.
  await using grown = site(list, {
    size: 20,
    onPage(count) {
      if (count > 1) list.push(118 + count);
      return undefined;
    },
  });
  expect(await grown.read()).toEqual(upTo(119, 70));
  expect(list.length).toBeGreaterThan(120);

  const shrinking = upTo(119);
  await using shrunk = site(shrinking, {
    size: 20,
    onPage(count) {
      if (count > 1) shrinking.splice(-count, 1);
      return undefined;
    },
  });
  expect(await shrunk.read()).toEqual(upTo(119, 70));
});

test("the proof of a claim still reads every comment, the oldest first", async () => {
  await using jira = site(upTo(119));
  const { complete, entries } = await jira.client.comments(ISSUE);
  expect([complete, entries.map(({ id }) => Number(id))]).toEqual([
    true,
    upTo(119),
  ]);
  expect(jira.asked).toEqual([
    "?orderBy=created&startAt=0&maxResults=100",
    "?orderBy=created&startAt=99&maxResults=100",
  ]);
  await using silent = site(upTo(119), {
    onPage: (count) => (count === 2 ? said({}, 503) : undefined),
  });
  const read = await silent.client.comments(ISSUE);
  expect([read.complete, read.entries.length]).toEqual([false, 100]);
});
