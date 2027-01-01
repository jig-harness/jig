// Scope: what an agent is given of a Jira issue, on the production path of a
// host against a real Hub and a stand-in Jira: the newest comments, the oldest
// first, or no agent when Jira does not show them, and all that a text holds.
import { expect, setDefaultTimeout, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as F from "./hub-jira-fixture.ts";
import {
  ISSUE,
  type JiraWorld,
  openJiraWorld,
  WORK_ID,
} from "./hub-jira-e2e-world.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";

setDefaultTimeout(60_000);
const CLAIM = ["assign", "move 21", "mark"];
const UNDO = ["move 11", "unassign", "unmark"];
const soon = async (ms: number, signal?: AbortSignal) => {
  await sleep(Math.min(ms, 5), undefined, signal ? { signal } : undefined);
};

async function comment({ jira }: JiraWorld, words: string | object[]) {
  const inline =
    typeof words === "string" ? [{ type: "text", text: words }] : words;
  const content = [{ type: "paragraph", content: inline }];
  const url = `${jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/comment`;
  const said = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${F.JIRA_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body: { type: "doc", version: 1, content } }),
  });
  expect(said.status).toBe(201);
}
async function commentUpTo(world: JiraWorld, count: number) {
  // Jira sorts by the time alone, so no two have the same one.
  const { state } = world.jira;
  const clock = state.nowMs;
  let last = 0;
  state.nowMs = () => (last = Math.max(last + 1, clock()));
  for (let one = 1; one <= count; one += 1)
    await comment(world, `Comment ${one}`);
}
const from = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, at) => `Comment ${first + at}`);

/** Answers the pages of comments of the agent's own reads alone, which begin
 * with the issue's description. The first of them comes before the claim. */
function onAgentsPages(
  { jira }: JiraWorld,
  answer: (startAt: number, read: number) => Response | undefined,
) {
  let isAgents = false;
  let read = 0;
  jira.state.override = ({ method, rawPath, query }) => {
    if (method === "GET" && rawPath.endsWith("/comment"))
      return isAgents ? answer(Number(query.startAt), read) : undefined;
    isAgents = query.fields?.includes("description") === true;
    if (isAgents) read += 1;
    return undefined;
  };
}
const silence = () => new Response("{}", { status: 503 });
const given = (world: JiraWorld) =>
  world
    .snapshot()
    .tracker.comments.map(({ body }: { readonly body: string }) => body);

/** Jira gives fewer comments at once than it is asked for. */
function inSmallPages({ jira }: JiraWorld, size: number) {
  const before = jira.state.override;
  jira.state.override = (request) => {
    if (request.method === "GET" && request.rawPath.endsWith("/comment"))
      Object.assign(request.query, { maxResults: String(size) });
    return before?.(request);
  };
}
const eventsOf = ({ events }: ReturnType<typeof openAttempts>, name: string) =>
  events.filter(({ event }) => event === name).map(({ details }) => details);

test("an agent gets the newest of 119 comments, also when later pages are silent", async () => {
  await using world = await openJiraWorld();
  await commentUpTo(world, 118);
  await comment(world, "Do only part A");
  onAgentsPages(world, (startAt) => (startAt > 0 ? silence() : undefined));
  const host = openAttempts(world, {}, {}, soon);
  await host.takeNewest();
  expect(world.agentRan()).toBe(true);
  expect(given(world)).toEqual([...from(70, 118), "Do only part A"]);
  expect(world.writes().slice(-7)).toEqual(["mark", ...CLAIM, ...UNDO]);
});

test.each([
  { page: "later", isSilentAt: (startAt: number) => startAt > 0 },
  { page: "first", isSilentAt: (startAt: number) => startAt === 0 },
])(
  "no agent starts when the $page page is silent, and the next attempt gets all",
  async ({ isSilentAt }) => {
    await using world = await openJiraWorld();
    await commentUpTo(world, 119);
    let silentRead = 1;
    onAgentsPages(world, (startAt, read) =>
      read === silentRead && isSilentAt(startAt) ? silence() : undefined,
    );
    inSmallPages(world, 20);
    const host = openAttempts(world, {}, {}, soon);
    // Before the claim: nothing is written, and the offer stands.
    await expect(host.takeNewest()).rejects.toThrow("refused-for-now");
    expect(world.writes()).toHaveLength(119);

    // After it: the claim is taken back, and nobody has to look.
    silentRead = 3;
    await host.takeNewest();
    expect(world.agentRan()).toBe(false);
    expect(world.writes().slice(119)).toEqual([...CLAIM, ...UNDO]);
    expect(world.shown()).toEqual([null, "To Do"]);
    expect(world.work()?.refusalHold).toBeUndefined();
    expect(eventsOf(host, "released")).toMatchObject([
      { reason: "refused-before-launch" },
    ]);

    // As after any read without an answer, a person asks for another attempt.
    await world.grantRetry(WORK_ID);
    await world.offer();
    await host.takeNewest(new AbortController().signal);
    expect(given(world)).toEqual(from(70, 119));
  },
);

test("smart links, mentions and addresses reach the agent, in the description and in a comment", async () => {
  const text = (words: string, href?: string) => ({
    ...{ type: "text", text: words },
    ...(href ? { marks: [{ type: "link", attrs: { href } }] } : {}),
  });
  const content = [
    text("Do what stands in "),
    { type: "inlineCard", attrs: { url: "https://docs.example/plan" } },
    text(" and ask "),
    { type: "mention", attrs: { id: "person-7", text: "@Robin" } },
    text(", see "),
    text("here", "https://docs.example/more"),
  ];
  const description = {
    ...{ type: "doc", version: 1 },
    content: [{ type: "paragraph", content }],
  };
  await using world = await openJiraWorld({ description });
  await comment(world, content);
  const host = openAttempts(world, {}, {}, soon);
  await host.takeNewest();
  const words =
    "Do what stands in https://docs.example/plan and ask @Robin, see here (https://docs.example/more)";
  expect(world.snapshot().tracker.body).toBe(words);
  expect(given(world)).toEqual([words]);
});
