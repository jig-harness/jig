import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { GitHubDoor } from "../github.ts";
import { dispatchFault, WriteRefusal } from "../personal-write.ts";
import { NOW } from "./fixtures.ts";
import {
  FakeGitHub,
  issue,
  question,
  REPO,
  TOKEN,
  writesFixture,
} from "./personal-fixtures.ts";

const { signal } = new AbortController();
const wait = { optionId: "no", note: "" };
const include = { optionId: "yes", note: "After the release" };

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof WriteRefusal) return error.message;
    throw error;
  }
  throw new Error("Expected a refusal");
}

test("an answer is one comment with exactly the confirmed text", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, include, signal);
  expect(github.writes).toEqual([]);
  expect(prepared.write).toStartWith(
    "answer scope: choose Include [16b74bb8ddf6]\nnote scope: After the release\n\n<!-- jig-send-answer",
  );
  await writes.send(prepared, signal);
  expect(github.writes.map(({ url }) => url)).toEqual([
    `https://api.github.com/repos/${REPO}/issues/8/comments`,
  ]);
  expect(github.comments[0]?.body).toBe(prepared.write);
  expect(writes.outcome(prepared.subject)).toMatchObject({ state: "sent" });
  for (const { url, init } of github.calls) {
    expect(new URL(url).origin).toBe("https://api.github.com");
    expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
    expect(url).not.toContain(TOKEN);
  }
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "Already sent",
  );
  expect(github.writes).toHaveLength(1);
});

test("a duplicate answer is refused and a different one names what it replaces", async () => {
  const { writes, github } = await writesFixture();
  const { write } = await writes.prepareAnswer(question, wait, signal);
  github.comments.push({ user: { login: "other" }, body: write });
  await writes.prepareAnswer(question, wait, signal);
  github.comments.push({ user: { login: "person" }, body: write });
  expect(await refusal(writes.prepareAnswer(question, wait, signal))).toContain(
    "already sent this answer",
  );
  const changed = await writes.prepareAnswer(question, include, signal);
  expect(changed.warning).toContain("replaces your earlier answer");
});

test("an answer is withdrawn when anything it was confirmed against changes", async () => {
  const changes: Record<
    string,
    (fixture: Awaited<ReturnType<typeof writesFixture>>) => void
  > = {
    question: ({ hub }) => {
      hub.item = { ...question, summary: "Reframed" };
    },
    "question gone": ({ hub }) => {
      hub.item = undefined;
    },
    "live view": (fixture) => {
      const { view } = fixture.state;
      if (view) fixture.set({ view: { ...view, inbox: new Map() } });
    },
    connection: (fixture) => fixture.set({ phase: "offline" }),
    lock: ({ vault }) => vault.lock(),
    actor: ({ github }) => {
      github.user = { id: 99, login: "Person" };
    },
    "pull identity": ({ github }) => {
      github.pull.node_id = "PR_other";
    },
    "pull repository": ({ github }) => {
      github.pull.repo = "example/other";
    },
    "pull closed": ({ github }) => {
      github.pull.state = "closed";
    },
    "answer elsewhere": ({ github }) => {
      github.comments.push({
        user: { login: "Person" },
        body: "answer scope: approve [16b74bb8ddf6]",
      });
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    const fixture = await writesFixture();
    const { writes, github } = fixture;
    const prepared = await writes.prepareAnswer(question, include, signal);
    change(fixture);
    expect([name, await refusal(writes.send(prepared, signal))]).toEqual([
      name,
      expect.any(String),
    ]);
    expect([name, github.writes.length]).toEqual([name, 0]);
    expect(writes.outcome(prepared.subject)).toBeUndefined();
  }
});

test("a lost reply blocks another send until GitHub is read back", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "may or may not have been made",
  );
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  expect(await refusal(writes.prepareAnswer(question, wait, signal))).toContain(
    "Check whether",
  );
  await writes.reconcile(prepared.subject);
  expect(writes.outcome(prepared.subject)?.state).toBe("sent");
  expect(github.writes).toHaveLength(1);

  const missed = await writesFixture();
  const again = await missed.writes.prepareAnswer(question, wait, signal);
  missed.github.onWrite = () => {
    missed.github.comments.length = 0;
    return new Response("", { status: 502 });
  };
  await refusal(missed.writes.send(again, signal));
  await missed.writes.reconcile(again.subject);
  expect(missed.writes.outcome(again.subject)).toBeUndefined();
});

test("a second tab cannot send the same answer at the same time", async () => {
  const locks = {
    request: async (
      _name: string,
      _options: LockOptions,
      work: (lock: Lock | null) => Promise<void>,
    ) => work(null),
  } as unknown as LockManager;
  const { writes, github } = await writesFixture({ locks });
  const prepared = await writes.prepareAnswer(question, wait, signal);
  expect(await refusal(writes.send(prepared, signal))).toContain("Another tab");
  expect(github.writes).toEqual([]);
});

test("dispatch is one assignment in the tracker", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareDispatch(issue, signal);
  expect(prepared.write).toBe("Assign factory");
  await writes.send(prepared, signal);
  expect(github.writes).toHaveLength(1);
  expect(github.writes[0]?.url).toBe(
    `https://api.github.com/repos/${REPO}/issues/5/assignees`,
  );
  expect(github.writes[0]?.init.body).toBe('{"assignees":["factory"]}');
});

test("dispatch is refused when the tracker disagrees with the Hub", async () => {
  const cases: [string, (github: FakeGitHub) => void][] = [
    ["closed", ({ issue }) => Object.assign(issue, { state: "closed" })],
    ["assigned", ({ issue }) => issue.assignees.push("other")],
    ["blocked", ({ blockers }) => blockers.push("closed", "open")],
    ["another item", ({ issue }) => Object.assign(issue, { node_id: "I_9" })],
  ];
  for (const [name, change] of cases) {
    const { writes, github } = await writesFixture();
    change(github);
    await refusal(writes.prepareDispatch(issue, signal));
    expect([name, github.writes.length]).toEqual([name, 0]);
  }
  const moved = await writesFixture();
  moved.hub.row = { ...issue, evidenceRevision: 13 };
  expect(await refusal(moved.writes.prepareDispatch(issue, signal))).toContain(
    "The issue changed",
  );
});

test("dispatch stays off without complete evidence that nothing blocks it", async () => {
  const fixture = await writesFixture();
  const { state } = fixture;
  expect(dispatchFault(issue, state)).toBeUndefined();
  const blocked: [string, Partial<ViewerRowUpdate>][] = [
    ["Blocked by", { blockedBy: [{ ...blocker, issueId: "I_7" }] }],
    ["A stop or hold", { blockerKinds: ["hold"] }],
    ["already started", { prNumber: 9 }],
    ["Already assigned", { assignee: "other" }],
    ["not waiting", { workflowState: "in-progress" }],
    ["supports GitHub", { issueKey: "ENG-5", issueRef: foreign }],
  ];
  for (const [reason, change] of blocked)
    expect(dispatchFault({ ...issue, ...change }, state)).toContain(reason);
  const { blockedBy: _, ...unknown } = issue;
  expect(dispatchFault(unknown, state)).toContain("unknown");
  expect(dispatchFault(issue, fixture.rows(issue))).toContain("Blocked by 4");
});
const blocker = {
  trackerInstanceId: "tracker",
  namespace: REPO,
  issueId: "I_4",
  issueKey: "4",
};
const foreign = { ...blocker, issueId: "I_5", issueKey: "ENG-5" };

test("a write needs room in the token's own fresh limit", async () => {
  const { writes, github } = await writesFixture();
  github.balance.remaining = 500;
  expect(await refusal(writes.prepareAnswer(question, wait, signal))).toContain(
    "request limit is too low",
  );
  expect(github.calls.map(({ url }) => new URL(url).pathname)).toEqual([
    "/rate_limit",
  ]);
});

test("GitHub's plain refusals are certain and a redirect is not followed", async () => {
  const answers: [Response, string, boolean][] = [
    [new Response("", { status: 403 }), "unauthorized", false],
    [new Response("", { status: 422 }), "invalid", false],
    [new Response("", { status: 429 }), "rate-limited", false],
    [
      new Response("", {
        status: 307,
        headers: { location: "https://x.test" },
      }),
      "server-fault",
      true,
    ],
    [new Response("{", { status: 201 }), "unreachable", true],
  ];
  for (const [response, code, uncertain] of answers) {
    const github = new FakeGitHub();
    github.onWrite = () => response;
    const door = new GitHubDoor(TOKEN, signal, github.fetch);
    const failed = await door.postComment(REPO, 8, "text").catch((e) => e);
    expect(failed).toMatchObject({ code, uncertain });
    expect(github.writes).toHaveLength(1);
  }
});

test("an assignment GitHub silently ignores is not reported as sent", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareDispatch(issue, signal);
  github.onWrite = () => Response.json({ assignees: [] }, { status: 201 });
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "could not be used",
  );
  expect(writes.outcome(prepared.subject)).toBeUndefined();
});

test("a list too long to read whole cannot prove that nothing blocks", async () => {
  const github = new FakeGitHub();
  const door = new GitHubDoor(TOKEN, signal, github.fetch);
  github.blockers = Array(100).fill("closed");
  const failed = await door.openBlockers(REPO, 5).catch((e) => e);
  expect(failed).toMatchObject({ code: "invalid" });
  expect(door.takeCount()).toBe(5);
  github.blockers = ["closed", "open"];
  expect(await door.openBlockers(REPO, 5)).toBe(1);
  await door.assign(REPO, 5, "Factory");
  expect(door.takeCount()).toBe(2);
});

test("the record's time comes from the Hub's clock", async () => {
  const { writes } = await writesFixture();
  const { write } = await writes.prepareAnswer(question, wait, signal);
  expect(write).toContain(`"at":"${new Date(NOW).toISOString()}"`);
});
