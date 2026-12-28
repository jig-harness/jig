import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { carriesAnyLabel, GitHubDoor } from "../github.ts";
import {
  dispatchFault,
  PersonalWrites,
  WriteRefusal,
} from "../personal-write.ts";
import { IN_WORDS } from "../structured-answer.ts";
import { hello, NOW } from "./fixtures.ts";
import {
  FakeGitHub,
  issue,
  locks,
  newCredential,
  question,
  REPO,
  second,
  TOKEN,
  writesFixture,
} from "./personal-fixtures.ts";

const { signal } = new AbortController();
const wait = { optionId: "no", note: "" };
const include = { optionId: "yes", note: "After the release" };
const words = { optionId: IN_WORDS, note: "Only the first half" };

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
  // The preview's checks, the same checks again and the write.
  expect(github.calls).toHaveLength(2 * prepared.requests + 1);
  expect(writes.outcome(prepared.subject)).toMatchObject({
    state: "sent",
    requests: github.calls.length,
  });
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

test("an answer in words is one comment bound to the framing it answers", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, words, signal);
  expect(prepared.write).toStartWith(
    "answer scope: Only the first half [16b74bb8ddf6]\n\n<!-- jig-send-answer",
  );
  expect(prepared.write).not.toContain('"choice"');
  await writes.send(prepared, signal);
  expect(github.comments.map(({ body }) => body)).toEqual([prepared.write]);
  expect(
    await refusal(writes.prepareAnswer(question, words, signal)),
  ).toContain("Already sent");
});

test("an answer in words to a question asked again or reframed posts nothing", async () => {
  const { decision } = question;
  if (!decision) throw new Error("Missing test decision");
  const changes = [
    {
      ...question,
      occurrenceId: "park9",
      decision: { ...decision, occurrenceId: "park9" },
    },
    { ...question, decision: { ...decision, framingDigest: "aaaaaaaaaaaa" } },
  ];
  for (const item of changes) {
    const fixture = await writesFixture();
    const { writes, github, hub } = fixture;
    const prepared = await writes.prepareAnswer(question, words, signal);
    hub.item = item;
    expect(await refusal(writes.send(prepared, signal))).toContain(
      "The question changed",
    );
    expect(github.writes).toHaveLength(0);
  }
});

test("an uncertain answer in words is read back without saving the words", async () => {
  const fixture = await writesFixture();
  const { writes, github } = fixture;
  const prepared = await writes.prepareAnswer(question, words, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  const saved = fixture.storage.entries.get("jig-relay-outcomes") ?? "";
  expect(saved).toContain("jig-send-answer");
  expect(saved).not.toContain(words.note);
  const next = new PersonalWrites(fixture.viewer, fixture.vault, {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage: fixture.storage,
  });
  next.bind(hello);
  expect(next.outcome(prepared.subject)?.state).toBe("unknown");
  await next.reconcile(prepared.subject);
  expect(next.outcome(prepared.subject)?.state).toBe("sent");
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

test("a question asked again takes the same answer again", async () => {
  const { writes, github, hub, ...fixture } = await writesFixture();
  const first = await writes.prepareAnswer(question, wait, signal);
  await writes.send(first, signal);
  const [sent] = github.comments;
  if (!sent || !question.decision) throw new Error("Missing answer");
  sent.updated_at = second(question.createdAtMs - 1_000);
  const again = {
    ...question,
    occurrenceId: "park9",
    decision: { ...question.decision, occurrenceId: "park9" },
  };
  hub.item = again;
  const { view } = fixture.state;
  if (!view) throw new Error("Missing view");
  fixture.set({ view: { ...view, inbox: new Map([["inb-8", again]]) } });
  expect(writes.answered(question)).toBe(true);
  expect(writes.answered(again)).toBe(false);
  const prepared = await writes.prepareAnswer(again, wait, signal);
  expect(prepared.warning).toContain("came before this question was asked");
  await writes.send(prepared, signal);
  expect(github.writes).toHaveLength(2);
  // One card shows one answer, the last.
  expect(writes.answers().map(({ item }) => item.occurrenceId)).toEqual([
    "park9",
  ]);
  const reworded = {
    ...again,
    decision: { ...again.decision, framingDigest: "0123456789ab" },
  };
  expect(writes.answered(again)).toBe(true);
  expect(writes.answered(reworded)).toBe(false);
  // An old comment edited since the question was asked answers it.
  sent.updated_at = second(NOW);
  const other = await writesFixture();
  other.github.comments.push(sent);
  expect(
    await refusal(other.writes.prepareAnswer(question, wait, signal)),
  ).toContain("already sent this answer");
});

test("the answer edited last is the one that counts", async () => {
  const { writes, github } = await writesFixture();
  const answer = (body: string, secondsAgo: number) => ({
    user: { login: "Person" },
    body: `answer scope: ${body} [16b74bb8ddf6]`,
    updated_at: second(NOW - secondsAgo * 1_000),
  });
  github.comments.push(answer("choose Include", 5), answer("approve", 20));
  const prepared = await writes.prepareAnswer(question, wait, signal);
  expect(prepared.warning).toContain("replaces your earlier answer");
});

test("an answer in the question's own second does not count as after it", async () => {
  const decision = question.decision;
  if (!decision) throw new Error("Missing answer");
  const { writes, github } = await writesFixture();
  const at = second(question.createdAtMs);
  const answer = (name: string) => ({
    user: { login: "Person" },
    body: `answer scope: choose ${name} [${decision.framingDigest}]`,
    updated_at: at,
  });
  github.comments.push(answer("Wait"));
  const same = await writes.prepareAnswer(question, wait, signal);
  expect(same.warning).toContain("came before this question was asked");
  github.comments.length = 0;
  github.comments.push(answer("Include"));
  const different = await writes.prepareAnswer(question, include, signal);
  expect(different.warning).toContain("came before this question was asked");
});

test("a confirmed send stopped before its write says so", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  const controller = new AbortController();
  controller.abort();
  await refusal(writes.send(prepared, controller.signal));
  expect(github.writes).toEqual([]);
  expect(writes.outcome(prepared.subject)).toMatchObject({
    state: "refused",
    reason: expect.stringContaining("Nothing was sent"),
  });
});

test("an issue that waits again can be dispatched again", async () => {
  const fixture = await writesFixture();
  const { writes } = fixture;
  const prepared = await writes.prepareDispatch(issue, signal);
  await writes.send(prepared, signal);
  const after = (change: Partial<ViewerRowUpdate>) => {
    fixture.rows({ ...issue, ...change });
    writes.lapse();
    return writes.outcome(prepared.subject)?.state;
  };
  // Newer evidence may still predate the assignment.
  expect(after({ evidenceRevision: 13 })).toBe("sent");
  expect(after({ evidenceRevision: 14, assignee: "factory" })).toBe("sent");
  expect(after({ evidenceRevision: 15 })).toBeUndefined();
});

test("an answer is withdrawn when anything it was confirmed against changes", async () => {
  type Change = (fixture: Awaited<ReturnType<typeof writesFixture>>) => unknown;
  const changes: [reason: string, change: Change][] = [
    [
      "The question changed",
      ({ hub }) => {
        hub.item = { ...question, summary: "Reframed" };
      },
    ],
    [
      "The question changed",
      ({ hub }) => {
        hub.item = undefined;
      },
    ],
    [
      "The question changed",
      (fixture) => {
        const { view } = fixture.state;
        if (view) fixture.set({ view: { ...view, inbox: new Map() } });
      },
    ],
    ["live connection", (fixture) => fixture.set({ phase: "offline" })],
    ["No unlocked token", ({ vault }) => vault.lock()],
    [
      "What you confirmed has changed",
      async ({ vault }) => {
        await vault.add(newCredential);
      },
    ],
    [
      "another account",
      ({ github }) => {
        github.user = { id: 99, login: "Person" };
      },
    ],
    [
      "does not match",
      ({ github }) => {
        github.pull.node_id = "PR_other";
      },
    ],
    [
      "does not match",
      ({ github }) => {
        github.pull.repo = "example/other";
      },
    ],
    [
      "is closed",
      ({ github }) => {
        github.pull.state = "closed";
      },
    ],
    [
      "What you confirmed has changed",
      ({ github }) => {
        github.comments.push({
          user: { login: "Person" },
          body: "answer scope: approve [16b74bb8ddf6]",
        });
      },
    ],
  ];
  for (const [reason, change] of changes) {
    const fixture = await writesFixture();
    const { writes, github } = fixture;
    const prepared = await writes.prepareAnswer(question, include, signal);
    await change(fixture);
    expect(await refusal(writes.send(prepared, signal))).toContain(reason);
    expect([reason, github.writes.length]).toEqual([reason, 0]);
    expect(writes.outcome(prepared.subject)).toBeUndefined();
  }
});

test("a withdrawal during the GitHub checks prevents the confirmed write", async () => {
  const { writes, github, viewer, hub } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  viewer.inboxItem = async () => {
    const item = hub.item;
    hub.item = undefined;
    return item;
  };
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "The question changed",
  );
  expect(github.writes).toEqual([]);
});

test("an unusable success receipt leaves the answer uncertain", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  github.onWrite = () => Response.json({}, { status: 201 });
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "may or may not have been made",
  );
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  await writes.reconcile(prepared.subject);
  expect(writes.outcome(prepared.subject)?.state).toBe("sent");
  expect(github.writes).toHaveLength(1);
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
  github.down = true;
  const stillDown = await refusal(writes.reconcile(prepared.subject));
  expect(stillDown).toContain("still unknown whether this was sent");
  expect(stillDown).not.toContain("Nothing was sent");
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  github.down = false;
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
  expect(await refusal(missed.writes.reconcile(again.subject))).toContain(
    "does not show it yet",
  );
  expect(missed.writes.outcome(again.subject)?.state).toBe("unknown");
  expect(
    await refusal(missed.writes.prepareAnswer(question, wait, signal)),
  ).toContain("Check whether");
  // A person who checked GitHub themselves can clear the uncertain attempt.
  expect(missed.storage.entries.has("jig-relay-outcomes")).toBe(true);
  missed.writes.discard(again.subject);
  expect(missed.writes.outcome(again.subject)).toBeUndefined();
  expect(missed.storage.entries.has("jig-relay-outcomes")).toBe(false);
  const cleared = await missed.writes.prepareAnswer(question, wait, signal);
  expect(cleared.write).toBe(again.write);
});

test("leaving during the final checks saves no write to read back", async () => {
  const fixture = await writesFixture();
  const { writes, github, viewer, hub } = fixture;
  const prepared = await writes.prepareAnswer(question, wait, signal);
  const controller = new AbortController();
  viewer.inboxItem = async () => {
    controller.abort();
    return hub.item;
  };
  await refusal(writes.send(prepared, controller.signal));
  expect(github.writes).toEqual([]);
  expect(writes.outcome(prepared.subject)?.state).toBe("refused");
  expect(fixture.storage.entries.has("jig-relay-outcomes")).toBe(false);
});

test("a write is refused when the recovery record cannot be saved", async () => {
  const fixture = await writesFixture();
  const { writes, github, storage } = fixture;
  const prepared = await writes.prepareAnswer(question, wait, signal);
  storage.setItem = () => {
    throw new Error("full");
  };
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "recovery record",
  );
  expect(github.writes).toEqual([]);
});

test("a write is refused when the browser silently drops the recovery record", async () => {
  const { writes, github } = await writesFixture({
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  });
  const prepared = await writes.prepareAnswer(question, wait, signal);
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "refused to keep the recovery record",
  );
  expect(github.writes).toEqual([]);
});

test("an uncertain write is restored on the next page and blocks another send", async () => {
  const fixture = await writesFixture();
  const { writes, github } = fixture;
  const prepared = await writes.prepareAnswer(question, include, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  const saved = fixture.storage.entries.get("jig-relay-outcomes") ?? "";
  expect(saved).toContain("jig-send-answer");
  expect(saved).not.toContain("After the release");
  expect(saved).not.toContain("Include the draft?");
  const next = new PersonalWrites(fixture.viewer, fixture.vault, {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage: fixture.storage,
  });
  next.bind(hello);
  expect(next.outcome(prepared.subject)).toMatchObject({
    state: "unknown",
    attempt: { subject: prepared.subject, target: prepared.target },
  });
  expect(
    await refusal(next.prepareAnswer(question, include, signal)),
  ).toContain("Check whether");
  // A positive read-back settles it and drops the saved attempt.
  await next.reconcile(prepared.subject);
  expect(next.outcome(prepared.subject)?.state).toBe("sent");
  expect(fixture.storage.entries.has("jig-relay-outcomes")).toBe(false);
});

test("an uncertain dispatch also survives a reload and blocks another send", async () => {
  const fixture = await writesFixture();
  const { writes, github } = fixture;
  const prepared = await writes.prepareDispatch(issue, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  const next = new PersonalWrites(fixture.viewer, fixture.vault, {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage: fixture.storage,
  });
  next.bind(hello);
  expect(next.outcome(prepared.subject)?.state).toBe("unknown");
  expect(await refusal(next.prepareDispatch(issue, signal))).toContain(
    "Check whether",
  );
});

test("saved uncertain writes merge across tabs and people", async () => {
  const fixture = await writesFixture();
  const { writes, github, viewer, vault, storage } = fixture;
  const page = {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage,
  };
  const analyst = new PersonalWrites(viewer, vault, page);
  analyst.bind(hello);
  const answer = await writes.prepareAnswer(question, include, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(answer, signal));
  const dispatch = await analyst.prepareDispatch(issue, signal);
  await refusal(analyst.send(dispatch, signal));
  const saved = JSON.parse(
    storage.entries.get("jig-relay-outcomes") ?? "null",
  ) as { scopes: { items: { subject: string }[] }[] };
  const subjects = saved.scopes.flatMap((scope) =>
    scope.items.map(({ subject }) => subject),
  );
  expect(subjects).toContain(answer.subject);
  expect(subjects).toContain(dispatch.subject);
  // Another person's bind leaves this person's saved attempts in place.
  writes.bind({ instanceId: "hub", principalId: "next" });
  expect(writes.outcome(answer.subject)).toBeUndefined();
  expect(storage.entries.has("jig-relay-outcomes")).toBe(true);
  writes.bind(hello);
  expect(writes.outcome(answer.subject)?.state).toBe("unknown");
  expect(writes.outcome(dispatch.subject)?.state).toBe("unknown");
});

test("forgetting the tokens keeps an uncertain write to read back", async () => {
  const { writes, github, vault } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, include, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  vault.forget();
  expect(writes.outcome(prepared.subject)?.state).toBe("unknown");
  await vault.add(newCredential);
  expect(
    await refusal(writes.prepareAnswer(question, include, signal)),
  ).toContain("Check whether the earlier attempt");
  expect(github.writes).toHaveLength(1);
});

test("an open tab sees another tab's uncertain write before it sends", async () => {
  const { writes, github, viewer, vault, storage } = await writesFixture();
  const other = new PersonalWrites(viewer, vault, {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage,
  });
  other.bind(hello);
  const ready = await other.prepareAnswer(question, include, signal);
  const prepared = await writes.prepareAnswer(question, include, signal);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  expect(await refusal(other.send(ready, signal))).toContain(
    "Check whether the earlier attempt",
  );
  expect(github.writes).toHaveLength(1);
  expect(other.outcome(ready.subject)?.state).toBe("unknown");
});

test("a second tab cannot send the same answer at the same time", async () => {
  const { writes, github } = await writesFixture({ locks: locks(false) });
  const prepared = await writes.prepareAnswer(question, wait, signal);
  expect(await refusal(writes.send(prepared, signal))).toContain("Another tab");
  expect(github.writes).toEqual([]);
});

test("a browser that cannot keep its tabs apart sends nothing", async () => {
  const { writes, github } = await writesFixture({ locks: undefined });
  const prepared = await writes.prepareAnswer(question, wait, signal);
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "cannot keep two tabs from sending",
  );
  expect(github.writes).toEqual([]);
});

test("the saved recovery record never holds the person's choice", async () => {
  const { writes, github, storage } = await writesFixture();
  const { options } = question.decision?.framing.call ?? { options: [] };
  const chosen = options.find(({ id }) => id === include.optionId)?.name;
  if (!chosen) throw new Error("Option unavailable");
  const prepared = await writes.prepareAnswer(question, include, signal);
  expect(prepared.write).toContain(chosen);
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  await refusal(writes.send(prepared, signal));
  const saved = storage.entries.get("jig-relay-outcomes");
  expect(saved).toContain("jig-send-answer");
  expect(saved).not.toContain(chosen);
  expect(saved).not.toContain(include.note);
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

test("hosted Dispatch sends work.dispatch to the Hub and labels a numeric GitHub issue with a closed dependency", async () => {
  const fixture = await writesFixture();
  const closedIssue = {
    trackerInstanceId: "github.com",
    namespace: "1001",
    issueId: "4",
    issueKey: "4",
  };
  const row: ViewerRowUpdate = {
    ...issue,
    workId: "issue:github.com:1001:5",
    issueRef: {
      trackerInstanceId: "github.com",
      namespace: "1001",
      issueId: "5",
      issueKey: "5",
    },
    state: "waiting",
    issueLabels: [],
    blockedBy: [closedIssue],
  };
  delete row.workflowState;
  const { github, writes, hub, viewer } = fixture;
  const openIssue: ViewerRowUpdate = {
    workId: "issue:github.com:1001:4",
    repoId: REPO,
    issueKey: "4",
    issueRef: closedIssue,
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  // Direct Hub dispatch works even when no pickup label is configured.
  expect(dispatchFault(row, fixture.state)).toBeUndefined();
  fixture.set({ authority: { ...hello, githubPickupLabel: "jig:pickup" } });
  hub.row = row;
  fixture.rows(row, openIssue);
  expect(dispatchFault(row, fixture.state)).toBe("Blocked by 4.");
  // The feed drops an issue that closes and still names it as a dependency.
  fixture.rows(row);
  const dispatched: unknown[] = [];
  viewer.change = (async (kind: string, payload: unknown) => {
    dispatched.push({ kind, payload });
    return {
      requestId: "offer-1",
      requestRevision: 1,
      state: "applied",
      recordedAtMs: NOW,
      grantRevision: hello.grantRevision,
      grantExpiresAtMs: hello.grantExpiresAtMs,
      serverTimeMs: NOW,
    };
  }) as typeof viewer.change;

  const prepared = await writes.prepareDispatch(row, signal);
  expect(prepared.write).toBe(
    "Dispatch through Jig, then add label jig:pickup as Person",
  );
  expect(github.writes).toEqual([]);
  await writes.send(prepared, signal);
  expect(dispatched).toMatchObject([
    {
      kind: "work.dispatch",
      payload: { workId: row.workId, expectedEvidenceRevision: 12 },
    },
  ]);
  expect(github.writes.map(({ url, init }) => [url, init.body])).toEqual([
    [
      "https://api.github.com/repositories/1001/issues/5/labels",
      '{"labels":["jig:pickup"]}',
    ],
  ]);
});

test("hosted Dispatch takes a retried issue and refuses a published one", async () => {
  const fixture = await writesFixture();
  fixture.set({ authority: { ...hello, githubPickupLabel: "jig:pickup" } });
  const { workflowState: _, ...rest } = issue;
  const retried: ViewerRowUpdate = {
    ...rest,
    workId: "issue:github.com:1001:5",
    issueRef: {
      trackerInstanceId: "github.com",
      namespace: "1001",
      issueId: "5",
      issueKey: "5",
    },
    state: "waiting",
    issueLabels: [],
    blockedBy: [],
    // The row keeps the host of the attempt that failed.
    hostId: "host-1",
  };
  expect(dispatchFault(retried, fixture.state)).toBeUndefined();
  const pull = {
    forgeId: "github.com",
    repoId: REPO,
    pullId: "8",
    prNumber: 8,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    baseRef: "main",
    evidenceRevision: 1,
    state: "closed",
    linkSource: "dispatcher",
  } as const;
  expect(
    dispatchFault({ ...retried, linkedPulls: [pull] }, fixture.state),
  ).toContain("not waiting");
  // One that a person merged says nothing against the retry.
  expect(
    dispatchFault(
      {
        ...retried,
        linkedPulls: [{ ...pull, state: "merged", linkSource: "pr-body" }],
      },
      fixture.state,
    ),
  ).toBeUndefined();
  // A person resumed what the merged one left of the issue.
  const resumed = { ...retried, reason: "Another attempt is available." };
  for (const state of ["merged", "closed"] as const)
    expect(
      dispatchFault(
        { ...resumed, linkedPulls: [{ ...pull, state }] },
        fixture.state,
      ),
    ).toBeUndefined();
  for (const state of ["open", "draft"] as const)
    expect(
      dispatchFault(
        {
          ...resumed,
          linkedPulls: [
            { ...pull, state: "merged" },
            { ...pull, pullId: "9", prNumber: 9, state },
          ],
        },
        fixture.state,
      ),
    ).toBeDefined();
  expect(
    dispatchFault({ ...retried, state: "blocked" }, fixture.state),
  ).toContain("not waiting");
});

test("a pickup label GitHub returns in another case is accepted", async () => {
  const github = new FakeGitHub();
  github.onWrite = () =>
    Response.json([{ name: "JIG:PICKUP" }], { status: 201 });
  const door = new GitHubDoor(TOKEN, signal, github.fetch);
  await door.markForPickup("1001", 5, "jig:pickup");
  expect(github.labels).toEqual(["jig:pickup"]);
});

test("carriesAnyLabel compares GitHub labels without regard to case", () => {
  expect(carriesAnyLabel(["JIG:Pickup"], ["jig:pickup", "jig:hold"])).toBe(
    true,
  );
  expect(carriesAnyLabel(["JIG:HOLD"], ["jig:pickup", "jig:hold"])).toBe(true);
  expect(carriesAnyLabel(undefined, ["jig:hold"])).toBe(false);
});

test("an unconfirmed pickup label write has an uncertain outcome", async () => {
  const github = new FakeGitHub();
  github.onWrite = () => Response.json([]);
  const door = new GitHubDoor(TOKEN, signal, github.fetch);
  await expect(
    door.markForPickup("1001", 5, "jig:pickup"),
  ).rejects.toMatchObject({
    code: "invalid",
    uncertain: true,
  });
  expect(github.labels).toEqual(["jig:pickup"]);
});

test("a hold label in any case holds a hosted dispatch", async () => {
  const fixture = await writesFixture();
  fixture.set({ authority: { ...hello, githubPickupLabel: "jig:pickup" } });
  const { workflowState: _, ...rest } = issue;
  const row: ViewerRowUpdate = {
    ...rest,
    workId: "issue:github.com:1001:5",
    issueRef: {
      trackerInstanceId: "github.com",
      namespace: "1001",
      issueId: "5",
      issueKey: "5",
    },
    state: "waiting",
    issueLabels: ["JIG:HOLD"],
    blockedBy: [],
  };
  expect(dispatchFault(row, fixture.state)).toContain("jig:hold");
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

test("the final admission rereads the limit and reserves the rest of the act", async () => {
  const { writes, github } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  // Another client spends the token after the preview.
  github.balance.remaining = 505;
  github.calls.length = 0;
  expect(await refusal(writes.send(prepared, signal))).toContain(
    "request limit is too low",
  );
  expect(github.writes).toEqual([]);
  expect(github.calls.map(({ url }) => new URL(url).pathname)).toEqual([
    "/rate_limit",
  ]);
});

test("GitHub's plain refusals are certain and a redirect is not followed", async () => {
  const answers: [Response, string, boolean][] = [
    [new Response("", { status: 403 }), "unauthorized", false],
    [new Response("", { status: 422 }), "rejected", false],
    [new Response("", { status: 429 }), "rate-limited", false],
    [
      new Response("", {
        status: 307,
        headers: { location: "https://x.test" },
      }),
      "server-fault",
      true,
    ],
    [new Response("{", { status: 201 }), "invalid", true],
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
    "did not assign that account",
  );
  // The panel that sent it may be gone, so the reason outlives its request.
  expect(writes.outcome(prepared.subject)).toMatchObject({ state: "refused" });
  github.issue.assignees.length = 0;
  await writes.prepareDispatch(issue, signal);
  expect(writes.outcome(prepared.subject)).toBeUndefined();
});

test("an answer without assignees is not read as nobody assigned", async () => {
  const door = new GitHubDoor(TOKEN, signal, async () =>
    Response.json({
      id: 500,
      number: 5,
      state: "open",
      repository_url: `https://api.github.com/repos/${REPO}`,
    }),
  );
  await expect(door.issue(REPO, 5)).rejects.toMatchObject({ code: "invalid" });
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

test("an outcome never reaches the next person, nor holds the credential", async () => {
  const { writes, github, vault } = await writesFixture();
  const prepared = await writes.prepareAnswer(question, wait, signal);
  const door = vault.accountFor(REPO)?.door;
  github.onWrite = () => {
    writes.bind({ instanceId: "hub", principalId: "next" });
    return Response.json(
      {
        html_url: `https://github.com/${REPO}/pull/8#issuecomment-1`,
      },
      { status: 201 },
    );
  };
  await writes.send(prepared, signal);
  expect(github.writes).toHaveLength(1);
  expect(writes.answers()).toEqual([]);
  // An outcome keeps who sent it, with no way back to the account's door.
  expect(prepared.sender).toEqual({
    login: "Person",
    dispatchTo: "factory",
    revision: expect.any(String),
  });
  expect(JSON.stringify(prepared)).not.toContain(TOKEN);
  await expect(door?.account()).rejects.toThrow();
});
