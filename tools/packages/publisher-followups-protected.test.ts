// Scope: automatic and manual approval, and recovery of follow-up writes.
import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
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
    const move = "tracker.write:state-transition";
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
      action: "state-transition",
      targetState: "state:ops-pending",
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
      policy: `${PARKING}plan_epic: { ops_check_command: [bun, ops.ts] }\n`,
    });
    const asked: object[] = [];
    const askOpsCheck = async (question: object) => {
      asked.push(question);
      return answer as NonNullable<typeof answer>;
    };
    const publisher = host.start(answer ? { askOpsCheck } : {});
    expect(await publisher.publish(request)).toMatchObject(published);
    expect(host.forge.issues[0]?.state).toBe(state);
    if (answer)
      expect(asked).toMatchObject([
        {
          repo: REPO,
          baseSha: mergeSha,
          command: ["bun", "ops.ts"],
          key: "#7",
        },
      ]);
  }
});

test("a step that comes to be owed before the close keeps the issue open", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host);
  host.effects.beforeHandOver = () => {
    if (host.effects.slots.length === 2)
      Object.assign(host.forge.issues[0] ?? {}, {
        body: "## Manual steps\n\n- [ ] Rotate the key",
      });
  };
  expect(await host.start().publish(request)).toMatchObject({
    ...published,
    undone: expect.stringContaining("owe an operator step"),
  });
  expect(host.forge.issues[0]?.state).toBe("open");
});
