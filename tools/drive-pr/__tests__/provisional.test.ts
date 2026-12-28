/**
 * Provisional decisions under the `wide` autonomy level: `provisional-reply.ts`
 * posts, resolves and records one only at `wide` and only for the class
 * `escalated`; `reply-to-thread.ts` refuses the marker from anyone else;
 * `reconcile-replied-threads.ts` and `triage-thread.ts` skip a thread that
 * stands on one; the round's sweep parks a thread a person commented on
 * under `human-thread` and leaves one a person only unresolved; and a re-arm
 * at `wide` hands unanswered `escalated` parks on to be decided
 * provisionally, refusing when one is a registry class. Every script runs
 * against the fake forge in `provisional-fixtures.ts`.
 */
import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PROVISIONAL_MARKER } from "../../../packages/harness/src/shared/drive/outcome.ts";
import {
  actionableParkKeys,
  listedThreadStandsOnProvisional,
  standsOnProvisionalReply,
} from "../../../packages/harness/src/skills/drive-pr/lib/provisional.ts";
import { provisionalBody } from "../../../packages/harness/src/skills/drive-pr/provisional-reply.ts";
import {
  certainReversal,
  reversalInConversation,
} from "../../../packages/harness/src/skills/drive-pr/lib/provisional.ts";
import { parkRecord } from "./park-record-fixture.ts";
import { reversalParkedKeys } from "../../../packages/harness/src/skills/drive-pr/lib/state/decisions.ts";
import {
  type Comment,
  commentNodes,
  fakeForge,
  type Forge,
  RRC,
  runIn,
  SCRIPTS,
  threadsPayload,
} from "./provisional-fixtures.ts";
import { hasState, writeState } from "./state-rows.ts";

const WIDE = "autonomy:\n  level: wide\n";
const UNATTENDED = "autonomy:\n  level: unattended\n";
const DRIVER = { DRIVE_PR_TARGET: "12" };
const FINDING: Comment = {
  author: "review-bot[bot]",
  association: "NONE",
  body: "The retry budget should be raised.",
};
const INCOMPLETE =
  "the thread has more comments than one page holds, so its history is incomplete";
/** A partial answer the forge client passes on with exit 0. */
const GRAPHQL_ERROR = JSON.stringify({
  data: { node: null },
  errors: [{ message: "Something went wrong" }],
});
const REPLY = "**wont-fix** — the retry budget is the configured one.";
const PROVISIONAL: Comment = {
  author: "operator",
  association: "MEMBER",
  body: provisionalBody(REPLY, "escalated"),
};

async function rule(forge: Forge, ruling: Record<string, unknown>) {
  const r = await runIn(
    forge,
    join(SCRIPTS, "drive-state.ts"),
    ["rule", "12"],
    {
      stdin: JSON.stringify({ key: "PRRT_p", ...ruling }),
      env: DRIVER,
    },
  );
  expectSpawnExit(r, 0);
}

async function provisionalReply(
  forge: Forge,
  cls = "escalated",
  ruling: Record<string, unknown> | null = {
    verdict: "escalate",
    class: "escalated",
  },
) {
  if (ruling !== null) await rule(forge, ruling);
  return runIn(
    forge,
    join(SCRIPTS, "provisional-reply.ts"),
    [
      "PRRT_p",
      "12",
      "--class",
      cls,
      "--what",
      "kept the configured retry budget",
    ],
    { stdin: REPLY, env: DRIVER },
  );
}

async function decisions(forge: Forge) {
  const got = await runIn(forge, join(SCRIPTS, "drive-state.ts"), [
    "get",
    "12",
  ]);
  expectSpawnExit(got, 0);
  const state = JSON.parse(got.stdout);
  return {
    decisions: state.decisions ?? [],
    parked: state.parked,
    events: state.events ?? [],
  };
}

function recordRecoveredReply(
  forge: Forge,
  overrides: Record<string, unknown> = {},
) {
  const payload: Record<string, unknown> = {
    class: "provisional-reply",
    what: "kept the configured retry budget",
    record: "https://example.invalid/PRRT_p/comment-1",
    reverse: "comment on the thread as an owner, member or collaborator",
    key: "PRRT_p",
    outcome: "wont-fix",
    recovered: true,
    ...overrides,
  };
  if (overrides.outcome === undefined && "outcome" in overrides)
    delete payload.outcome;
  return runIn(
    forge,
    join(SCRIPTS, "drive-state.ts"),
    ["record-decision", "12"],
    {
      env: { ...DRIVER, DRIVE_PR_POLICY_BASE: "" },
      stdin: JSON.stringify(payload),
    },
  );
}

describe("provisional-reply.ts", () => {
  it("under wide, replies provisionally, resolves the thread and records the decision", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    const r = await provisionalReply(forge);
    expectSpawnExit(r, 0);
    const [reply] = forge.replies();
    expect(reply?.threadId).toBe("PRRT_p");
    expect(reply?.body).toStartWith(
      "**wont-fix** **provisional** — the retry budget is the configured one.",
    );
    expect(reply?.body).toContain("comment on this thread");
    expect(reply?.body.trimEnd().endsWith(PROVISIONAL_MARKER)).toBe(true);
    expect(forge.resolved()).toEqual(["PRRT_p"]);
    const { decisions: d } = await decisions(forge);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      class: "provisional-reply",
      level: "wide",
      key: "PRRT_p",
      outcome: "wont-fix",
      record: "https://example.invalid/reply-1",
    });
  });

  it("under unattended, refuses: nothing is posted, resolved or recorded", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING]);
    const r = await provisionalReply(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("only wide decides an escalation provisionally");
    expect(forge.replies()).toEqual([]);
    expect(forge.resolved()).toEqual([]);
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("refuses a class a person must decide, even under wide", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    const r = await provisionalReply(forge, "human-decision");
    expectSpawnExit(r, 3);
    expect(forge.replies()).toEqual([]);
  });

  it("takes the class from the arbiter's recorded ruling, not the caller's flag", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    const none = await provisionalReply(forge, "escalated", null);
    expectSpawnExit(none, 3);
    expect(none.stderr).toContain("no arbiter ruling is recorded");
    const merge = await provisionalReply(forge, "escalated", {
      verdict: "escalate",
      class: "merge",
    });
    expectSpawnExit(merge, 3);
    expect(merge.stderr).toContain("with the class 'merge'");
    const person = await provisionalReply(forge, "escalated", {
      verdict: "escalate",
      humanDecision: true,
    });
    expectSpawnExit(person, 3);
    expect(forge.replies()).toEqual([]);
  });

  it("refuses a fix: only rejected, wont-fix or deferred", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    const r = await runIn(
      forge,
      join(SCRIPTS, "provisional-reply.ts"),
      ["PRRT_p", "12", "--class", "escalated", "--what", "raised it"],
      { stdin: "**accepted** — raised the budget.", env: DRIVER },
    );
    expectSpawnExit(r, 2);
    expect(forge.replies()).toEqual([]);
  });

  it("a retry with the reply already on the thread posts nothing and records once", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    expectSpawnExit(await provisionalReply(forge), 0);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    expectSpawnExit(await provisionalReply(forge), 0);
    expect(forge.replies()).toHaveLength(1);
    expect((await decisions(forge)).decisions).toHaveLength(1);
  });

  it.each([
    ["the level changed", DRIVER],
    ["the policy became unreadable", { ...DRIVER, DRIVE_PR_POLICY_BASE: "" }],
  ] as const)(
    "a retry completes a posted reply after %s",
    async (_reason, env) => {
      const forge = fakeForge(UNATTENDED);
      await rule(forge, { verdict: "escalate", class: "escalated" });
      forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
      const r = await runIn(
        forge,
        join(SCRIPTS, "provisional-reply.ts"),
        ["PRRT_p", "12", "--class", "escalated", "--what", "kept the budget"],
        { stdin: "**rejected** — the budget is right.", env },
      );
      expectSpawnExit(r, 0);
      expect(forge.replies()).toEqual([]);
      expect(forge.resolved()).toEqual(["PRRT_p"]);
      const { decisions: d } = await decisions(forge);
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({
        at: "2026-10-27T00:01:00.000Z",
        level: "wide",
        outcome: "wont-fix",
      });
    },
  );

  it("refuses recovery evidence from an untrusted author", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, { ...PROVISIONAL, author: "reader" }]);
    const r = await recordRecoveredReply(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("existing provisional reply");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("refuses recovery evidence from another pull request", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    forge.write(
      "thread-PRRT_p-pr.json",
      JSON.stringify({
        number: 13,
        repository: { nameWithOwner: "example-org/example-repo" },
      }),
    );
    const r = await recordRecoveredReply(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("not on this pull request");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("refuses recovery evidence from the same pull request number in another repository", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    forge.write(
      "thread-PRRT_p-pr.json",
      JSON.stringify({
        number: 12,
        repository: { nameWithOwner: "other-org/other-repo" },
      }),
    );
    const r = await recordRecoveredReply(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("other-org/other-repo");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("refuses recovery when the supplied outcome disagrees with the posted provisional reply", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    const r = await recordRecoveredReply(forge, { outcome: "rejected" });
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("does not match");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("refuses a malformed recovery outcome without coercing it", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    const r = await recordRecoveredReply(forge, { outcome: { toString: 1 } });
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("does not match");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("preserves the verified outcome from the posted reply when recovery omits outcome", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    forge.write(
      "thread-PRRT_p-pr.json",
      JSON.stringify({
        number: 12,
        repository: { nameWithOwner: "Example-Org/Example-Repo" },
      }),
    );
    const r = await recordRecoveredReply(forge, { outcome: undefined });
    expectSpawnExit(r, 0);
    const { decisions: d } = await decisions(forge);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      at: "2026-10-27T00:01:00.000Z",
      class: "provisional-reply",
      level: "wide",
      key: "PRRT_p",
      outcome: "wont-fix",
      record: "https://example.invalid/PRRT_p/comment-1",
    });
  });

  it("records a recovered provisional reply idempotently without duplicating or losing reversal state", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    expectSpawnExit(await recordRecoveredReply(forge), 0);
    expectSpawnExit(await recordRecoveredReply(forge), 0);
    expect((await decisions(forge)).decisions).toHaveLength(1);
    await reverseProvisional(forge);
    expectSpawnExit(await recordRecoveredReply(forge), 0);
    const afterReversalReplay = (await decisions(forge)).decisions;
    expect(afterReversalReplay).toHaveLength(1);
    expect(afterReversalReplay[0].reversed).toMatchObject({ by: "lead" });
  });

  it("reconciles a mismatched stored outcome during recovery while preserving reversal state", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    await recordProvisional(forge, "rejected");
    await reverseProvisional(forge);
    expectSpawnExit(
      await recordRecoveredReply(forge, { outcome: "rejected" }),
      3,
    );
    expectSpawnExit(
      await recordRecoveredReply(forge, { outcome: undefined }),
      0,
    );
    const reconciled = (await decisions(forge)).decisions;
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      key: "PRRT_p",
      outcome: "wont-fix",
      record: "https://example.invalid/PRRT_p/comment-1",
      reversed: {
        by: "lead",
        url: "https://example.invalid/PRRT_p/comment-2",
        at: "2026-10-27T00:02:00.000Z",
      },
    });
  });

  it("a retry reconciles a mismatched stored outcome for the posted reply", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    await recordProvisional(forge, "rejected");
    expectSpawnExit(await provisionalReply(forge, "escalated", null), 0);
    expect(forge.replies()).toEqual([]);
    const reconciled = (await decisions(forge)).decisions;
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].outcome).toBe("wont-fix");
  });

  it("says why recovery evidence did not read instead of placing it elsewhere", async () => {
    const forge = fakeForge(UNATTENDED);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    forge.write("more-PRRT_p", "");
    const r = await recordRecoveredReply(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain(INCOMPLETE);
    expect(r.stderr).not.toContain("not on this pull request");
    expect((await decisions(forge)).decisions).toEqual([]);
  });

  it("posts nothing and says why when the thread did not read", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING]);
    forge.write("answer-PRRT_p.json", GRAPHQL_ERROR);
    const r = await provisionalReply(forge);
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain(
      "could not read thread PRRT_p: GitHub GraphQL: Something went wrong",
    );
    expect(forge.replies()).toEqual([]);
  });

  it("a retry records but never resolves a reply a person commented after, and the sweep parks its reversal", async () => {
    const forge = fakeForge(WIDE);
    await rule(forge, { verdict: "escalate", class: "escalated" });
    forge.thread("PRRT_p", [
      FINDING,
      PROVISIONAL,
      { author: "lead", association: "OWNER", body: "Raise it." },
    ]);
    const r = await runIn(
      forge,
      join(SCRIPTS, "provisional-reply.ts"),
      ["PRRT_p", "12", "--class", "escalated", "--what", "kept the budget"],
      { stdin: REPLY, env: DRIVER },
    );
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("no longer stands");
    expect(forge.resolved()).toEqual([]);
    const recorded = (await decisions(forge)).decisions;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      key: "PRRT_p",
      outcome: "wont-fix",
      record: "https://example.invalid/PRRT_p/comment-1",
    });
    expectSpawnExit(await sweep(forge), 0);
    const { decisions: d, parked } = await decisions(forge);
    expect(d[0].reversed).toMatchObject({ by: "lead" });
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ key: "PRRT_p", class: "human-thread" });
  });
});

describe("record-decision for decide's provisional ruling", () => {
  const ruling = JSON.stringify({
    class: "decide-provisional",
    what: "kept one parser module",
    record: "https://example.invalid/pull/12#issuecomment-1",
    reverse: "comment `answer parser-split: …` on the pull request",
    key: "parser-split",
  });
  const record = (forge: Forge) =>
    runIn(forge, join(SCRIPTS, "drive-state.ts"), ["record-decision", "12"], {
      stdin: ruling,
      env: DRIVER,
    });

  it("is recorded at wide", async () => {
    const forge = fakeForge(WIDE);
    expectSpawnExit(await record(forge), 0);
    expect((await decisions(forge)).decisions[0]).toMatchObject({
      class: "decide-provisional",
      key: "parser-split",
      level: "wide",
    });
  });

  it("is refused below wide", async () => {
    const forge = fakeForge(UNATTENDED);
    const r = await record(forge);
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("only at the wide autonomy level");
  });

  it("names the conversation's own failure when its reversal is unreadable", async () => {
    const forge = fakeForge(WIDE);
    expectSpawnExit(await record(forge), 0);
    forge.write("fail-comments-after", "0");
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("1");
    expect(r.stderr).toContain(
      "the pull request's conversation did not read: gh exited 1: comments failed",
    );
  });
});

describe("reply-to-thread.ts", () => {
  it("refuses a body carrying the provisional marker from any other producer", async () => {
    const forge = fakeForge(WIDE);
    const r = await runIn(forge, join(RRC, "reply-to-thread.ts"), ["PRRT_p"], {
      stdin: PROVISIONAL.body,
    });
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("PROVISIONAL_MARKER");
    expect(forge.replies()).toEqual([]);
  });
});

describe("the sweeps skip a thread standing on a provisional decision", () => {
  it("reconcile-replied-threads.ts leaves it unresolved, action provisional", async () => {
    const forge = fakeForge(WIDE);
    forge.write(
      "threads.json",
      threadsPayload([{ id: "PRRT_p", comments: [FINDING, PROVISIONAL] }]),
    );
    const r = await runIn(
      forge,
      join(SCRIPTS, "reconcile-replied-threads.ts"),
      ["12"],
    );
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({
      threadId: "PRRT_p",
      outcome: "wont-fix",
      action: "provisional",
    });
    expect(forge.resolved()).toEqual([]);
  });

  it("triage-thread.ts refuses to decide it again", async () => {
    const forge = fakeForge(WIDE);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    const r = await runIn(
      forge,
      join(SCRIPTS, "triage-thread.ts"),
      ["PRRT_p", "12"],
      { stdin: "**rejected** — not a defect.", env: DRIVER },
    );
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain("stands on a provisional decision");
    expect(forge.replies()).toEqual([]);
    expect(forge.resolved()).toEqual([]);
  });

  it("the round gate counts it as no work, until a person comments", () => {
    const listed = (comments: Comment[]) => ({
      threadId: "PRRT_p",
      commentsTruncated: false,
      comments: commentNodes("PRRT_p", comments).map((comment, index) => ({
        ...comment,
        authorRepositoryWriter:
          comments[index]?.author === "operator" ||
          comments[index]?.author === "lead",
      })),
    });
    const chat: Comment = {
      author: "coderabbitai[bot]",
      association: "NONE",
      body: "Acknowledged.\n<!-- coderabbit-ai-generated:v1 -->",
    };
    expect(
      listedThreadStandsOnProvisional(listed([FINDING, PROVISIONAL])),
    ).toBe(true);
    expect(
      listedThreadStandsOnProvisional(listed([FINDING, PROVISIONAL, chat])),
    ).toBe(true);
    expect(
      listedThreadStandsOnProvisional(
        listed([
          FINDING,
          PROVISIONAL,
          { author: "lead", association: "OWNER", body: "Please fix it." },
        ]),
      ),
    ).toBe(false);
    expect(
      listedThreadStandsOnProvisional({
        ...listed([FINDING, PROVISIONAL]),
        commentsTruncated: true,
      }),
    ).toBe(false);
  });
});

/** Run `sweepProvisional` for PR 12 in the forge's tree and environment. */
async function sweep(forge: Forge) {
  return runIn(
    forge,
    "-e",
    [
      `import(${JSON.stringify(join(SCRIPTS, "lib", "driver", "provisional-sweep.ts"))}).then(async (m) => console.log(JSON.stringify(await m.sweepProvisional("12"))));`,
    ],
    { env: DRIVER },
  );
}

async function recordProvisional(forge: Forge, outcome = "wont-fix") {
  await rule(forge, { verdict: "escalate", class: "escalated" });
  const r = await runIn(
    forge,
    join(SCRIPTS, "drive-state.ts"),
    ["record-decision", "12"],
    {
      env: DRIVER,
      stdin: JSON.stringify({
        class: "provisional-reply",
        what: "kept the configured retry budget",
        record: "https://example.invalid/PRRT_p/comment-1",
        reverse: "comment on the thread",
        key: "PRRT_p",
        outcome,
      }),
    },
  );
  expectSpawnExit(r, 0);
}

async function reverseProvisional(forge: Forge) {
  const reversed = await runIn(
    forge,
    join(SCRIPTS, "drive-state.ts"),
    ["reverse-decision", "12"],
    {
      env: DRIVER,
      stdin: JSON.stringify({
        key: "PRRT_p",
        by: "lead",
        url: "https://example.invalid/PRRT_p/comment-2",
        at: "2026-10-27T00:02:00.000Z",
      }),
    },
  );
  expectSpawnExit(reversed, 0);
}

describe("a person reverses a provisional decision by commenting, never by an unresolve", () => {
  it("a trusted comment on the thread is recorded as the reversal and parked under human-thread", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    forge.thread("PRRT_p", [
      FINDING,
      PROVISIONAL,
      {
        author: "lead",
        association: "OWNER",
        body: "Please raise it after all.",
      },
    ]);
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("null");
    const { decisions: d, parked } = await decisions(forge);
    expect(d[0].reversed).toMatchObject({
      by: "lead",
      url: "https://example.invalid/PRRT_p/comment-2",
    });
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({
      key: "PRRT_p",
      kind: "thread",
      class: "human-thread",
    });
    expect(parked[0].record).toBeUndefined();
    expect(parked[0].decision).toMatchObject({
      schema: "parked-decision/v1",
      class: "human-thread",
      call: { recommended: "follow" },
    });
    const keys = await runIn(forge, join(SCRIPTS, "drive-state.ts"), [
      "reversal-parked-keys",
      "12",
    ]);
    expectSpawnExit(keys, 0);
    expect(keys.stdout).toBe("PRRT_p\n");
  });

  it("the gate counts a reversed decision's park whatever its key, and nothing else", () => {
    const at = "2026-01-01T00:00:00Z";
    const decided = {
      what: "kept the budget",
      reverse: "answer on the pull request",
      record: "https://example.invalid/c/1",
      level: "wide",
      at,
    };
    const reversed = { by: "lead", url: "https://example.invalid/c/2", at };
    expect(
      reversalParkedKeys(
        [{ key: "budget" }, { key: "PRRT_other" }, { key: "standing" }],
        [
          { ...decided, class: "decide-provisional", key: "budget", reversed },
          { ...decided, class: "decide-provisional", key: "standing" },
          {
            ...decided,
            class: "decide-reversible",
            key: "PRRT_other",
            reversed,
          },
        ] as never,
      ),
    ).toEqual(["budget"]);
  });

  it("an unreadable drive state ends the sweep with exit 1, never the round going on", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    expect(hasState(forge.stateDir, "12")).toBe(true);
    writeState(forge.stateDir, "12", "not json");
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("1");
    expect(r.stderr).toContain("cannot read PR #12's drive state");
  });

  it("an unresolve alone, or a bot's comment, changes nothing", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    forge.thread("PRRT_p", [
      FINDING,
      PROVISIONAL,
      {
        author: "coderabbitai[bot]",
        association: "NONE",
        body: "Acknowledged.",
      },
    ]);
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    const { decisions: d, parked } = await decisions(forge);
    expect(d[0].reversed).toBeUndefined();
    expect(parked).toEqual([]);
  });

  it("a thread that cannot be read ends the round as INDETERMINATE", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("1");
  });

  it("a thread with more comments than one page reads as unreadable, never as no reversal", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    forge.thread("PRRT_p", [FINDING, PROVISIONAL]);
    forge.write("more-PRRT_p", "");
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("1");
    expect(r.stderr).toContain(INCOMPLETE);
  });

  it("a thread answer that carries GraphQL errors names them", async () => {
    const forge = fakeForge(WIDE);
    await recordProvisional(forge);
    forge.write("answer-PRRT_p.json", GRAPHQL_ERROR);
    const r = await sweep(forge);
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("1");
    expect(r.stderr).toContain("GitHub GraphQL: Something went wrong");
  });
});

const RECORD = (cls: string) =>
  parkRecord("Should the retry budget be raised for this pull request?", cls);

async function park(forge: Forge, key: string, cls: string) {
  const r = await runIn(
    forge,
    join(SCRIPTS, "drive-state.ts"),
    ["park", "12", "--key", key, "--kind", "thread", "--class", cls],
    { stdin: RECORD(cls), env: DRIVER },
  );
  expectSpawnExit(r, 0);
  forge.thread(key, [FINDING]);
}

/** Run `admitAnsweredParks` for PR 12's state, as a re-arm does. */
async function rearm(forge: Forge) {
  return runIn(
    forge,
    "-e",
    [
      `import(${JSON.stringify(join(SCRIPTS, "lib", "driver", "rearm.ts"))}).then(async (m) => console.log(JSON.stringify(await m.admitAnsweredParks(await m.readDriveState("12"), false))));`,
    ],
    { env: DRIVER },
  );
}

describe("re-arming a HITL-parked drive with items unanswered", () => {
  it("at wide, keeps a disputed escalation parked instead of deciding over people's answers", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    const at = new Date(Date.now() + 60_000).toISOString();
    forge.thread("PRRT_e1", [
      FINDING,
      { author: "alice", association: "OWNER", body: "approve", at },
      { author: "bob", association: "MEMBER", body: "wait, don't", at },
    ]);
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toBe("");
    expect(r.stderr).toContain("answers that do not settle it");
    expect((await decisions(forge)).parked).toHaveLength(1);
  });

  it("hands a structured approval's chosen option and decision to the next pass", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    forge.thread("PRRT_e1", [
      FINDING,
      {
        author: "alice",
        association: "OWNER",
        body: "approve",
        at: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    const notice = JSON.parse(r.stdout.trim()) as string;
    expect(notice).toContain(
      "@alice chose **Keep it** (the recommended option)",
    );
    expect(notice).toContain("## Options");
    expect(notice).not.toContain("RE-ARMED TO DECIDE PROVISIONALLY");
    expect((await decisions(forge)).parked).toEqual([]);
  });

  it("at wide, unparks escalated items for the first round to decide provisionally", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    await park(forge, "PRRT_e2", "escalated");
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    const notice = JSON.parse(r.stdout.trim()) as string;
    expect(notice).toStartWith("RE-ARMED TO DECIDE PROVISIONALLY");
    expect(notice).toContain("PRRT_e1");
    const { parked, events } = await decisions(forge);
    expect(parked).toEqual([]);
    expect(events.map((e: { cause: string }) => e.cause)).toEqual([
      "provisional",
    ]);
  });

  it("refuses when one unanswered item's class is a registry class", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    await park(forge, "PRRT_m", "merge");
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toBe("");
    expect(r.stderr).toContain("class merge, which only a person decides");
    expect((await decisions(forge)).parked).toHaveLength(2);
  });

  it("at wide, decides nothing provisionally when an item's thread could not be read", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    rmSync(join(forge.dir, "thread-PRRT_e1.json"));
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toBe("");
    expect(r.stderr).toContain("nothing is decided provisionally");
    expect((await decisions(forge)).parked).toHaveLength(1);
  });

  it("names each thread's own reason when answers could not be read", async () => {
    const forge = fakeForge(WIDE);
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    await park(forge, "PRRT_e2", "escalated");
    forge.write("more-PRRT_e1", "");
    forge.write("answer-PRRT_e2.json", GRAPHQL_ERROR);
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toBe("");
    expect(r.stderr).toContain(`thread PRRT_e1 (${INCOMPLETE})`);
    expect(r.stderr).toContain(
      "thread PRRT_e2 (GitHub GraphQL: Something went wrong)",
    );
    expect((await decisions(forge)).parked).toHaveLength(2);
  });

  it("names the conversation's failure beside the thread's when neither read", async () => {
    const forge = fakeForge(WIDE);
    await park(forge, "PRRT_e1", "escalated");
    forge.write("more-PRRT_e1", "");
    forge.write("fail-comments-after", "0");
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain(
      `parked thread PRRT_e1 (${INCOMPLETE}), nor the pull request's conversation (gh exited 1: comments failed)`,
    );
    expect((await decisions(forge)).parked).toHaveLength(1);
  });

  it("names the conversation as the reason a readable thread stays unread", async () => {
    const forge = fakeForge(WIDE);
    await park(forge, "PRRT_e1", "escalated");
    forge.write("fail-comments-after", "0");
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain(
      "thread PRRT_e1 (the pull request's conversation did not read: gh exited 1: comments failed)",
    );
    expect((await decisions(forge)).parked).toHaveLength(1);
  });

  it("says why the checkout's repository did not resolve before a thread read", async () => {
    const read = (forge: Forge) =>
      runIn(forge, "-e", [
        `import(${JSON.stringify(join(SCRIPTS, "lib", "thread-comments.ts"))}).then(async (m) => console.log(JSON.stringify(await m.threadComments("PRRT_p"))));`,
      ]);
    const failing = fakeForge(WIDE);
    failing.write("fail-repo-view", "");
    const failed = await read(failing);
    expectSpawnExit(failed, 0);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      ok: false,
      failure: {
        reason:
          "could not resolve the checkout's repository: gh exited 1: repo view failed",
      },
    });
    const garbled = fakeForge(WIDE);
    garbled.write("repo-view.txt", "not a repository\n");
    const misread = await read(garbled);
    expectSpawnExit(misread, 0);
    expect(JSON.parse(misread.stdout)).toEqual({
      ok: false,
      failure: {
        code: "invalid",
        reason: "the checkout's repository did not read as owner/name",
      },
    });
  });

  it("below wide, unparks nothing while an item is unanswered", async () => {
    const forge = fakeForge(
      "autonomy:\n  level: unattended\n  max_level: wide\n",
    );
    forge.write("comments-12.json", []);
    await park(forge, "PRRT_e1", "escalated");
    const r = await rearm(forge);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout.trim())).toBe("");
    expect((await decisions(forge)).parked).toHaveLength(1);
  });
});

describe("actionableParkKeys", () => {
  it("keeps the park of a thread that is no longer open", () => {
    const sets = {
      keys: new Set(["standalone", "resolved", "open"]),
      reversals: new Set<string>(),
      selfParked: new Set<string>(),
    };
    expect(actionableParkKeys(sets)).toEqual([
      "open",
      "resolved",
      "standalone",
    ]);
  });
});

describe("certainReversal", () => {
  const comment = {
    author: "other",
    association: "MEMBER",
    at: "2026-11-10T11:00:00Z",
    url: "https://example.test/c",
    body: "answer ruling: choose the other way",
  };
  const read = (authorRepositoryWriter: boolean | null) =>
    certainReversal([{ ...comment, authorRepositoryWriter }], (listed) =>
      reversalInConversation(listed, "ruling", "2026-11-10T10:00:00Z"),
    );

  it("reads no answer while the only reversal's author is unverified", () => {
    expect(read(null)).toBeUndefined();
    expect(read(false)).toBeNull();
    expect(read(true)?.author).toBe("other");
  });
});

describe("standsOnProvisionalReply with an unverified author", () => {
  const stands = (authorRepositoryWriter: boolean | null) =>
    standsOnProvisionalReply([
      { authorRepositoryWriter: false, body: "a finding" },
      {
        authorRepositoryWriter: true,
        body: provisionalBody("**rejected** not a defect", "escalated"),
      },
      { authorRepositoryWriter, body: "I disagree" },
    ]);

  it("counts the thread as work", () => {
    expect(stands(null)).toBe(false);
    expect(stands(false)).toBe(true);
  });
});
