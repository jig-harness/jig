// Scope: automatic and manual approval, and recovery of follow-up writes.
import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { githubTracker } from "../../packages/dispatcher/src/publisher/tracker.ts";
import { marksOf } from "../../packages/dispatcher/src/publisher/marks.ts";
import { shownWrite } from "../../packages/dispatcher/src/publisher/followup.ts";
import { owedStep } from "../../plugin/shared/operator-steps.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { BRANCH, Killed, publisherScratch, REPO } from "./publisher-fixture.ts";
import {
  POLICY,
  protecting,
  published,
  patchFor,
  openPull,
  roundRequest,
  followupRequest,
} from "./publisher-rounds-fixture.ts";

test("follow-up approval is independent of the paths changed by a merge", async () => {
  await using automatic = publisherScratch();
  const { request } = followupRequest(automatic, {
    changedPath: ".github/workflows/test.yml",
    changedText: "on: push\n",
  });
  automatic.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(await automatic.start().publish(request)).toMatchObject(published);
  expect(automatic.forge.issueComments).toHaveLength(1);
  expect(automatic.forge.issues.find(({ number }) => number === 7)?.state).toBe(
    "closed",
  );
  expect(automatic.reports[0]).not.toHaveProperty("approvalId");

  await using manual = publisherScratch();
  const { request: unprotected } = followupRequest(manual, {
    policy: protecting(""),
  });
  manual.onWait(() => {
    expect(manual.forge.issueComments).toEqual([]);
    expect(manual.forge.issues).toHaveLength(1);
    const { id } = JSON.parse(manual.cli("proposals").stdout);
    expectSpawnExit(manual.cli("approve", id), 0);
  });
  const result = await manual
    .start({
      settings: { approval: false, followupApproval: true },
    })
    .publish(unprotected);
  expect(result).toMatchObject(published);
  expect(manual.reports[0]).toHaveProperty("approvalId");
});

test("new base protection asks again for a round", async () => {
  // Review/check round
  await using roundHost = publisherScratch();
  const pr = openPull(roundHost, protecting(""), { keepsBase: true });
  const req = roundRequest(roundHost, {
    ...pr,
    patch: patchFor(roundHost, "README.md", "updated\n"),
    reply: true,
  });
  roundHost.effects.beforeHandOver = () => {
    roundHost.effects.beforeHandOver = undefined;
    roundHost.remote.git("checkout", "--quiet", "main");
    roundHost.remote.commit(POLICY, protecting("README.md"));
    roundHost.remote.git("push", "--quiet", "origin", "main");
  };
  roundHost.onWait(() => {
    expect(roundHost.remote.show("rev-parse", BRANCH)).toBe(pr.headSha);
    expect(roundHost.forge.threadReplies).toEqual([]);
    const { id } = JSON.parse(roundHost.cli("proposals").stdout);
    expectSpawnExit(roundHost.cli("approve", id), 0);
  });
  expect(await roundHost.start().publish(req)).toEqual(published);
  expect(roundHost.reports).toMatchObject([
    { resultKind: "proposal" },
    { resultKind: "proposal", approvalId: expect.any(String) },
    { resultKind: "terminal", outcome: "completed" },
  ]);

  // Unreadable base right before push retries instead of failing
  await using retryHost = publisherScratch();
  const retryPr = openPull(retryHost, protecting(""), { keepsBase: true });
  const retryReq = roundRequest(retryHost, {
    ...retryPr,
    patch: patchFor(retryHost, "README.md", "retried\n"),
  });
  const { bare } = retryHost.remote;
  Object.assign(retryHost.forge.pulls[0] ?? {}, {
    recordedHeadSha: retryPr.headSha,
  });
  retryHost.effects.beforeHandOver = () => {
    retryHost.effects.beforeHandOver = undefined;
    renameSync(bare, `${bare}.away`);
  };
  let waited = 0;
  retryHost.onWait(() => {
    waited += 1;
    renameSync(`${bare}.away`, bare);
  });
  expect(await retryHost.start().publish(retryReq)).toEqual(published);
  expect(waited).toBe(1);
});

test.each([
  ["before create-followup", "tracker.write:create-followup", "killBefore"],
  ["after create-followup", "tracker.write:create-followup", "killAfter"],
  ["before comment", "tracker.write:comment", "killBefore"],
  ["after comment", "tracker.write:comment", "killAfter"],
  ["before close", "tracker.write:state-transition", "killBefore"],
  ["after close", "tracker.write:state-transition", "killAfter"],
] as const)(
  "an unasked follow-up killed %s writes each effect once after restart",
  async (...[, target, when]) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: protecting("") });
    host.effects[when] = target;
    await expect(host.start().publish(request)).rejects.toThrow(Killed);
    host.effects[when] = undefined;
    let asked = 0;
    host.onWait(() => {
      const { waiting } = JSON.parse(host.cli("proposals").stdout);
      if (waiting?.for !== "decision") return;
      asked += 1;
      if (asked === 3) host.effects.decideAbsent(target);
    });
    expect(await host.start().publish(request)).toMatchObject(published);
    expect(asked > 0).toBe(when === "killBefore");
    expect(
      host.forge.issues.filter((one) => one.title === "Deferred item"),
    ).toHaveLength(1);
    expect(host.forge.issueComments).toHaveLength(1);
    expect(host.forge.issues.find((one) => one.number === 7)?.state).toBe(
      "closed",
    );
    expect(new Set(host.effects.slots).size).toBe(host.effects.slots.length);
    expect(host.effects.slots).toHaveLength(3);
  },
);

test("somebody else's issue with the merge's mark keeps nothing from being filed", async () => {
  await using host = publisherScratch();
  const { request, mergeSha } = followupRequest(host, {
    policy: protecting(""),
  });
  const { filed } = marksOf(join(host.state, "publisher"), REPO, 41, mergeSha);
  const copied = {
    title: "Deferred item",
    body: `Mine.\n\n${filed("Deferred item")}`,
    state: "open",
    created_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
  } as const;
  host.forge.issues.push({ ...copied, number: 90, isForeign: true });
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(host.forge.issues.map(({ number }) => number)).toEqual([7, 90, 102]);
  expect(host.reports.at(-1)?.summary).not.toContain("already filed one");
});

test("an issue that Jig filed before stands behind somebody else's and still counts", async () => {
  await using host = publisherScratch();
  const { request, mergeSha } = followupRequest(host, {
    policy: protecting(""),
  });
  const { filed } = marksOf(join(host.state, "publisher"), REPO, 41, mergeSha);
  const copied = {
    title: "Deferred item",
    body: filed("Deferred item"),
    state: "open",
    created_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
  } as const;
  host.forge.issues.push({ ...copied, number: 89 });
  host.forge.issues.push({ ...copied, number: 90, isForeign: true });
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(host.forge.issues.map(({ number }) => number)).toEqual([7, 89, 90]);
  expect(host.reports.at(-1)?.summary).toContain("already filed one");
});

test("a revert during admission for the close leaves the issue open", async () => {
  await using host = publisherScratch();
  const { request, mergeSha } = followupRequest(host, {
    policy: protecting(""),
  });
  host.effects.beforeHandOver = () => {
    if (host.effects.slots.length !== 2) return;
    host.effects.beforeHandOver = undefined;
    host.remote.git("revert", "--no-edit", mergeSha);
    host.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await host.start().publish(request)).toMatchObject({
    ...published,
    undone: expect.stringContaining("was reverted"),
  });
  expect(host.forge.issueComments).toHaveLength(1);
  expect(host.forge.issues.find(({ number }) => number === 7)?.state).toBe(
    "open",
  );
});

test("an issue that a person reopened after the merge stays open", async () => {
  for (const [at, state] of [
    ["2026-12-20T01:00:00Z", "open"],
    ["2026-12-19T01:00:00Z", "closed"],
  ] as const) {
    await using host = publisherScratch();
    const { request } = followupRequest(host);
    Object.assign(host.forge.issues[0] ?? {}, { state_reason: "reopened" });
    host.forge.issueEvents.push({ event: "reopened", created_at: at });
    const result = await host.start().publish(request);
    expect(host.forge.issues[0]?.state).toBe(state);
    expect(host.forge.issueComments).toHaveLength(1);
    if (state === "open")
      expect(result).toMatchObject({
        undone: expect.stringContaining("reopened"),
      });
  }
});

test("the result names what the follow-up left out", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { assignee: "somebody" });
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(host.reports.at(-1)?.summary).toContain(
    'Left out: create-followup: "Deferred item" has no assignee',
  );
});

const PARKING = `issue_tracker:
  states: { in_review: "state:in-review", ops_pending: "state:ops-pending" }
`;

test.each(["", "killBefore", "killAfter"] as const)(
  "a manual-ops issue moves to ops-pending once and stays open %s",
  async (when) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: PARKING });
    const [issue] = host.forge.issues;
    Object.assign(issue ?? {}, {
      labels: [{ name: "manual-ops" }, { name: "state:in-review" }],
    });
    const move = "tracker.write:park-issue";
    if (when) {
      host.effects[when] = move;
      await expect(host.start().publish(request)).rejects.toThrow(Killed);
      host.effects[when] = undefined;
      let looks = 0;
      host.onWait(() => {
        if (++looks === 8) host.effects.decideAbsent(move);
      });
    }
    expect(await host.start().publish(request)).toMatchObject(published);
    expect(issue?.state).toBe("open");
    expect(issue?.labels).toEqual([
      { name: "manual-ops" },
      { name: "state:ops-pending" },
    ]);
    expect(host.forge.issueComments).toHaveLength(1);
    expect(host.forge.issueComments[0]?.body).toContain(
      "stays open in state:ops-pending",
    );
    expect(host.effects.effects.at(-1)?.target).toMatchObject({
      action: "park-issue",
      targetState: "state:ops-pending",
      removeLabels: expect.arrayContaining(["state:in-review"]),
    });
    const summary = host.reports.at(-1)?.summary;
    expect(summary).toContain("Left open in state:ops-pending");
    expect(summary).not.toContain("Closed");
  },
);

test("the ops check of the base branch is asked before the issue closes", async () => {
  for (const [answer, state] of [
    [{ status: "complete", evidence: "Run 5" }, "closed"],
    [{ status: "incomplete", evidence: null }, "open"],
    [undefined, "open"],
  ] as const) {
    await using host = publisherScratch();
    const { request, mergeSha } = followupRequest(host, {
      policy: `${PARKING}plan_epic: { ops_check_command: [bun, merged.ts] }\n`,
    });
    Object.assign(host.forge.issues[0] ?? {}, {
      labels: [{ name: "manual-ops" }],
    });
    host.remote.commit(
      POLICY,
      `${PARKING}plan_epic: { ops_check_command: [bun, current.ts] }\n`,
    );
    host.remote.git("push", "--quiet", "origin", "main");
    const baseSha = host.remote.show("rev-parse", "main");
    expect(baseSha).not.toBe(mergeSha);
    const asked: object[] = [];
    const askOpsCheck = async (question: object) => {
      asked.push(question);
      return answer as NonNullable<typeof answer>;
    };
    const publisher = host.start(answer ? { askOpsCheck } : {});
    expect(await publisher.publish(request)).toMatchObject(published);
    expect(host.forge.issues[0]?.state).toBe(state);
    if (answer)
      expect(asked).toEqual(
        Array.from({ length: state === "closed" ? 2 : 1 }, () =>
          expect.objectContaining({
            repo: REPO,
            baseSha,
            command: ["bun", "current.ts"],
            key: "#7",
          }),
        ),
      );
  }
});

test("an issue that owes no step closes without asking the ops check", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, {
    policy: `${PARKING}plan_epic: { ops_check_command: [bun, current.ts] }\n`,
  });
  const asked: object[] = [];
  const publisher = host.start({
    askOpsCheck: async (question: object) => {
      asked.push(question);
      return { status: "incomplete", evidence: "no entries" };
    },
  });
  expect(await publisher.publish(request)).toMatchObject(published);
  expect(asked).toEqual([]);
  expect(host.forge.issues[0]?.state).toBe("closed");
});

test("a step that comes to be owed before handover gets a newly approved parking move", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: PARKING });
  host.effects.beforeHandOver = () => {
    if (host.effects.slots.length !== 2) return;
    host.effects.beforeHandOver = undefined;
    Object.assign(host.forge.issues[0] ?? {}, {
      body: "## Manual steps\n\n- [ ] Rotate the key",
    });
  };
  const approvals: string[] = [];
  host.onWait(() => {
    const { id } = JSON.parse(host.cli("proposals").stdout);
    approvals.push(id);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  const result = await host
    .start({ settings: { followupApproval: true } })
    .publish(request);
  expect(result).toMatchObject(published);
  expect(new Set(approvals).size).toBe(2);
  expect(host.forge.issues[0]).toMatchObject({
    state: "open",
    labels: [{ name: "state:ops-pending" }],
  });
  expect(host.forge.issueComments).toHaveLength(2);
  expect(host.forge.issueComments[1]?.body).toContain("- [ ] Rotate the key");
});

test("a step that comes to be owed before handover asks the ops check", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, {
    policy: `${PARKING}plan_epic: { ops_check_command: [bun, current.ts] }\n`,
  });
  host.effects.beforeHandOver = () => {
    if (host.effects.slots.length !== 2) return;
    host.effects.beforeHandOver = undefined;
    Object.assign(host.forge.issues[0] ?? {}, {
      labels: [{ name: "manual-ops" }],
    });
  };
  const asked: object[] = [];
  host.onWait(() => {
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  const publisher = host.start({
    settings: { followupApproval: true },
    askOpsCheck: async (question: object) => {
      asked.push(question);
      return { status: "incomplete", evidence: "no entries" };
    },
  });
  expect(await publisher.publish(request)).toMatchObject(published);
  expect(asked).not.toEqual([]);
  expect(host.forge.issues[0]).toMatchObject({ state: "open" });
  expect(host.forge.issueComments.at(-1)?.body).toContain(
    "a step is not complete",
  );
});

test.each([
  {
    name: "a new checklist step",
    change: { body: "## Manual steps\n\n- [ ] Rotate the key" },
  },
  {
    name: "an incomplete label list",
    change: { labels: [{ name: "manual-ops" }, {}] },
  },
  {
    name: "an unreadable description",
    change: { body: undefined },
  },
])(
  "a command-backed close checks again for $name at handover",
  async ({ change }) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, {
      policy: `${PARKING}plan_epic: { ops_check_command: [bun, current.ts] }\n`,
    });
    const [issue] = host.forge.issues;
    Object.assign(issue ?? {}, { body: "", labels: [{ name: "manual-ops" }] });
    let asked = 0;
    let changed = false;
    host.effects.beforeHandOver = () => {
      if (host.effects.slots.length !== 2) return;
      host.effects.beforeHandOver = undefined;
      expect(asked).toBe(2);
      Object.assign(issue ?? {}, change);
      changed = true;
    };
    const publisher = host.start({
      askOpsCheck: async () => {
        asked += 1;
        return changed
          ? { status: "incomplete", evidence: null }
          : { status: "complete", evidence: "Original work complete" };
      },
    });
    expect(await publisher.publish(request)).toMatchObject(published);
    expect(issue?.state).toBe("open");
    expect(asked).toBe(3);
    expect(host.forge.issueComments.at(-1)?.body).toContain(
      "a step is not complete",
    );
  },
);

test("a command-backed close checks the managed policy again after approval", async () => {
  await using host = publisherScratch();
  const { request, mergeSha } = followupRequest(host, {
    policy: `${PARKING}plan_epic: { ops_check_command: [bun, first.ts] }\n`,
  });
  Object.assign(host.forge.issues[0] ?? {}, {
    labels: [{ name: "manual-ops" }],
  });
  const asked: string[] = [];
  host.onWait(() => {
    if (asked.length === 1) {
      host.remote.commit(
        POLICY,
        `${PARKING}plan_epic: { ops_check_command: [bun, later.ts] }\n`,
      );
      host.remote.git("push", "--quiet", "origin", "main");
    }
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  const publisher = host.start({
    settings: { followupApproval: true },
    askOpsCheck: async ({ baseSha }) => {
      asked.push(baseSha);
      return baseSha === mergeSha
        ? { status: "complete", evidence: "First answer" }
        : { status: "incomplete", evidence: null };
    },
  });
  expect(await publisher.publish(request)).toMatchObject(published);
  expect(asked.length).toBeGreaterThan(1);
  expect(host.forge.issues[0]).toMatchObject({ state: "open" });
  expect(host.forge.issueComments.at(-1)?.body).toContain(
    "a step is not complete",
  );
});

test("an approved v1 close with no recorded guard is checked after restart", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: PARKING });
  const settings = { followupApproval: true };
  host.onWait(() => {
    throw new Killed();
  });
  await expect(host.start({ settings }).publish(request)).rejects.toThrow(
    Killed,
  );
  const publication = openPublications(join(host.state, "publisher")).of(
    "hub",
    request.claim,
  );
  const prepared = publication.prepared();
  if (!prepared?.followup) throw new Error("Missing prepared close");
  const { prNumber, issue, writes, mergedAtMs, leftOut } = prepared.followup;
  const { version: _version, id: _id, ...content } = prepared;
  const legacy = publication.prepare({
    ...content,
    followup: { prNumber, issue, writes, mergedAtMs, leftOut },
  });
  publication.approve(legacy.id, 0);
  Object.assign(host.forge.issues[0] ?? {}, {
    labels: [{ name: "manual-ops" }],
  });
  host.onWait(() => {
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expect(id).not.toBe(legacy.id);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  expect(await host.start({ settings }).publish(request)).toMatchObject(
    published,
  );
  expect(host.forge.issues[0]).toMatchObject({
    state: "open",
    labels: [{ name: "manual-ops" }, { name: "state:ops-pending" }],
  });
});

test("a GitHub issue whose labels are not all readable counts as owing a step", async () => {
  await using host = publisherScratch();
  followupRequest(host, { policy: PARKING });
  const [issue] = host.forge.issues;
  const tracker = githubTracker(host.forge.origin, REPO, () => "token");
  Object.assign(issue ?? {}, { labels: [{ name: "area:tracker" }] });
  expect(await tracker.issue("7")).not.toHaveProperty("labelsIncomplete");
  for (const labels of [[{ name: "area:tracker" }, {}], null]) {
    Object.assign(issue ?? {}, { labels });
    const shown = await tracker.issue("7");
    expect(shown).toMatchObject({ labelsIncomplete: true });
    expect(owedStep(shown, "manual-ops")?.why).toContain("all its labels");
  }
});

test("an interrupted parking move is observed only when the old state label is gone", async () => {
  await using host = publisherScratch();
  followupRequest(host, { policy: PARKING });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, { labels: [{ name: "state:in-review" }] });
  const tracker = githubTracker(host.forge.origin, REPO, () => "token");
  const write = {
    action: "state-transition",
    state: "state:ops-pending",
    parks: ["state:in-review"],
  } as const;
  const followup = {
    issue: "7",
    prNumber: 1,
    mergedAtMs: 1,
    writes: [write],
    leftOut: [],
  };
  host.forge.refuseLabelRemoval = true;
  await expect(tracker.park("7", write.state, write.parks)).rejects.toThrow(
    "503",
  );
  expect(issue?.labels?.map(({ name }) => name)).toEqual([
    "state:in-review",
    "state:ops-pending",
  ]);
  expect(await shownWrite(tracker, followup, write)).toBeUndefined();
  host.forge.refuseLabelRemoval = false;
  await tracker.park("7", write.state, write.parks);
  expect(await shownWrite(tracker, followup, write)).toBeDefined();
});

test("a forge-closed issue clears state:in-progress without reopening or patching state", async () => {
  await using host = publisherScratch();
  const policy = `issue_tracker:
  states: { in_progress: "state:in-progress", in_review: "state:in-review" }
`;
  const { request } = followupRequest(host, { policy });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, {
    state: "closed",
    labels: [{ name: "area:tracker" }, { name: "state:in-progress" }],
  });
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(issue?.state).toBe("closed");
  expect(issue?.labels).toEqual([{ name: "area:tracker" }]);
  expect(host.effects.effects.at(-1)?.target).toMatchObject({
    action: "state-transition",
    targetState: "closed",
    removeLabels: expect.arrayContaining([
      "state:in-progress",
      "state:in-review",
    ]),
  });
  expect(
    host.forge.requests.filter(
      ({ method, path }) => method === "PATCH" && path.endsWith("/issues/7"),
    ),
  ).toEqual([]);
});

test("a follow-up from an older Hub closes without a label-removal effect", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, {
    policy: `issue_tracker:
  states: { in_progress: "state:in-progress" }
`,
  });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, {
    state: "open",
    labels: [{ name: "state:in-progress" }],
  });
  const claim = { ...request.claim, followup: { prNumber: 41 } };
  expect(await host.start().publish({ ...request, claim })).toMatchObject(
    published,
  );
  expect(issue?.state).toBe("closed");
  expect(issue?.labels).toEqual([{ name: "state:in-progress" }]);
  expect(host.effects.effects.at(-1)?.target).not.toHaveProperty(
    "removeLabels",
  );
});

test("a base change at handover re-prepares a forge-closed issue's label cleanup", async () => {
  await using host = publisherScratch();
  const policy = `issue_tracker:
  states: { in_progress: "state:in-progress", in_review: "state:in-review" }
`;
  const { request } = followupRequest(host, { policy });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, {
    state: "closed",
    labels: [{ name: "area:tracker" }, { name: "state:in-progress" }],
  });
  host.effects.beforeHandOver = () => {
    if (host.effects.slots.length !== 2) return;
    host.effects.beforeHandOver = undefined;
    host.remote.commit(
      POLICY,
      `issue_tracker:
  states: { in_review: "state:in-review" }
`,
    );
    host.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(issue?.state).toBe("closed");
  expect(issue?.labels).toEqual([
    { name: "area:tracker" },
    { name: "state:in-progress" },
  ]);
});

test("clearing labels on a forge-closed issue stops if the issue was reopened", async () => {
  await using host = publisherScratch();
  const policy = `issue_tracker:
  states: { in_progress: "state:in-progress" }
`;
  followupRequest(host, { policy });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, {
    state: "open",
    labels: [{ name: "area:tracker" }, { name: "state:in-progress" }],
  });
  const tracker = githubTracker(host.forge.origin, REPO, () => "token");
  await expect(
    tracker.close("7", "closed", ["state:in-progress"], undefined, true),
  ).rejects.toThrow("reopened meanwhile");
  expect(issue?.state).toBe("open");
  expect(issue?.labels).toEqual([
    { name: "area:tracker" },
    { name: "state:in-progress" },
  ]);
});

test("closing an open issue removes state:in-progress and only observes completion once gone", async () => {
  await using host = publisherScratch();
  const policy = `issue_tracker:
  states: { in_progress: "state:in-progress", in_review: "state:in-review" }
`;
  const { request } = followupRequest(host, { policy });
  const [issue] = host.forge.issues;
  Object.assign(issue ?? {}, {
    state: "open",
    labels: [{ name: "area:tracker" }, { name: "state:in-progress" }],
  });
  const tracker = githubTracker(host.forge.origin, REPO, () => "token");
  const write = {
    action: "state-transition",
    state: "closed",
    clearLabels: ["state:in-progress", "state:in-review"],
  } as const;
  const followup = {
    issue: "7",
    prNumber: 1,
    mergedAtMs: 1,
    writes: [write],
    leftOut: [],
  };
  host.forge.refuseLabelRemoval = true;
  await expect(
    tracker.close("7", write.state, write.clearLabels),
  ).rejects.toThrow("503");
  expect(issue?.state).toBe("closed");
  expect(issue?.labels?.map(({ name }) => name)).toEqual([
    "area:tracker",
    "state:in-progress",
  ]);
  expect(await shownWrite(tracker, followup, write)).toBeUndefined();
  host.forge.refuseLabelRemoval = false;
  expect(await host.start().publish(request)).toMatchObject(published);
  expect(issue?.state).toBe("closed");
  expect(issue?.labels).toEqual([{ name: "area:tracker" }]);
});
