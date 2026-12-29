// Scope: how a host tells the Hub that an attempt ended with a question
// (docs/adr/ADR-0036): once, in the same words after a restart, publishing
// nothing, and as a failed attempt to a Hub that does not take the question.
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { questionsTaken } from "../../packages/dispatcher/src/host/harness.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import type { PublishRequest } from "../../packages/dispatcher/src/publisher/publish.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type { WorkResultRequest } from "../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import { questionOf } from "./hub-question-fixture.ts";
import {
  Killed,
  type PublisherScratch,
  publisherScratch,
} from "./publisher-fixture.ts";
import { followupRequest, protecting } from "./publisher-rounds-fixture.ts";

type Payload = WorkResultRequest["payload"];

const measured: NonNullable<PublishRequest["measured"]> = {
  usage: {
    inputTokens: 120,
    outputTokens: 30,
    tokenBreakdown: [],
  },
} as unknown as NonNullable<PublishRequest["measured"]>;
const executionMeta = {
  procedure: "do-item",
  model: "claude-sonnet-5-5",
  exitCode: 0,
  durationMs: 9,
};

/** Only the claim and the lease of a request, as a question needs them. */
function attemptOf(host: PublisherScratch) {
  const { claim, signal, lease, obstacle, recheck } = followupRequest(host, {
    policy: protecting(""),
  }).request;
  return { claim, signal, lease, obstacle, recheck };
}
const resume = (
  host: PublisherScratch,
  request: ReturnType<typeof attemptOf>,
  more: object = {},
) =>
  host.start().resume(
    { ...request, ...more },
    () => [],
    async () => undefined,
  );

test("a question that was kept and not yet told is told after a restart", async () => {
  await using host = publisherScratch();
  const request = attemptOf(host);
  expect(host.start().canResume(request, [])).toBe(false);
  host.start().questions.keep(request.claim, questionOf());

  expect(host.start().canResume(request, [])).toBe(true);
  expect(await resume(host, request, { measured })).toMatchObject({
    state: "asked",
  });
  expect(host.reports).toEqual([
    expect.objectContaining({
      resultKind: "terminal",
      outcome: "asked",
      question: questionOf(),
      usage: measured.usage,
    }),
  ]);
  expect(host.effects.handOvers).toEqual([]);
});

test("a report that was lost is sent again in the same words", async () => {
  await using host = publisherScratch();
  const request = attemptOf(host);
  const sent: Payload[] = [];
  const dying = host.start({
    report: async (payload) => {
      sent.push(payload);
      throw new Killed();
    },
  });
  dying.questions.keep(request.claim, questionOf());
  // No proposal waits, and none is missing.
  const problems: string[] = [];
  const kept = openPublications(join(host.state, "publisher"));
  expect(kept.waiting((problem) => problems.push(problem))).toEqual([]);
  expect(problems).toEqual([]);
  await expect(
    dying.questions.tell({ ...request, executionMeta, measured }, questionOf()),
  ).rejects.toThrow(Killed);

  // What a later process reads of the run may differ, and is not told.
  await resume(host, request, { measured: { usage: { inputTokens: 1 } } });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ outcome: "asked", executionMeta });
  expect(host.reports).toEqual(sent);
  expect(host.effects.handOvers).toEqual([]);
});

/** Send one question to a Hub that refuses as `refuses` says. */
async function tell(refuses: (payload: Payload) => string | undefined) {
  await using host = publisherScratch();
  const sent: Payload[] = [];
  const report = hubResults(
    {
      signed: async (_path: string, { payload }: WorkResultRequest) => {
        sent.push(payload);
        const code = refuses(payload);
        if (code) throw new HubRefusal(code, "No");
      },
    } as unknown as Parameters<typeof hubResults>[0],
    () => ({}) as ReturnType<Parameters<typeof hubResults>[1]>,
  );
  await host
    .start({ report })
    .questions.tell({ ...attemptOf(host), executionMeta }, questionOf());
  return sent;
}

test("a Hub that does not know questions gets a failed attempt with the words", async () => {
  const sent = await tell((payload) =>
    "question" in payload ? "invalid-request" : undefined,
  );
  const last = sent.at(-1);
  expect(last).toMatchObject({
    outcome: "failed",
    summary: expect.stringContaining(questionOf().call.question),
  });
  expect(last?.summary?.length).toBeLessThanOrEqual(1_024);
  expect(last?.idempotencyKey).toBe(sent[0]?.idempotencyKey ?? "");
});

test("a question that the Hub holds already counts as told", async () => {
  expect(await tell(() => "key-reused")).toHaveLength(1);
});

test("an older Hub refuses to hear of questions, and the host works on without", async () => {
  using scratch = enrollmentScratch();
  const heard: string[] = [];
  let known = ["takenOverPulls"];
  await using hub = await openHub(scratch, "old-questions", {
    feed: ({ message }) => {
      const { id, payload } = message as { id: string; payload: object };
      const says = [
        "conflictPrecheck",
        "followupPickupLabel",
        "takenOverPulls",
        "questions",
        "followupQuestions",
      ].filter((n) => n in payload);
      heard.push(says.join());
      if (says.some((name) => !known.includes(name)))
        throw new RequestRefusal("invalid-request");
      const nowMs = scratch.clock.now();
      return {
        status: 200,
        message: {
          kind: "host.batch",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            cursor: "0",
            grantRevision: 1,
            grantExpiresAtMs: nowMs + 60_000,
            serverTimeMs: nowMs,
            events: [],
          },
        },
      };
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  const poll = async () => {
    heard.length = 0;
    await client.feed(null, AbortSignal.timeout(10_000));
    return [...heard];
  };
  const both = "takenOverPulls,questions";
  const all = `followupPickupLabel,${both}`;
  const withPrecheck = `conflictPrecheck,${all}`;
  expect(await poll()).toEqual([
    "conflictPrecheck,followupPickupLabel,takenOverPulls",
    "followupPickupLabel,takenOverPulls",
    "takenOverPulls",
  ]);
  client.enableQuestions("questions");
  expect(await poll()).toEqual([both, "takenOverPulls"]);
  expect(await poll()).toEqual(["takenOverPulls"]);
  // A Hub that is older still, and then one that knows both.
  known = [];
  expect(await poll()).toEqual(["takenOverPulls", ""]);
  expect(await poll()).toEqual([""]);
  known = ["takenOverPulls", "questions"];
  scratch.advance(600_000);
  // The newest words are left out first, so the questions are still heard.
  expect(await poll()).toEqual([withPrecheck, all, both]);
  expect(await poll()).toEqual([both]);
  known = ["followupPickupLabel", "takenOverPulls", "questions"];
  scratch.advance(600_000);
  expect(await poll()).toEqual([withPrecheck, all]);

  // The questions of follow-ups are left out after conflictPrecheck, and said once.
  client.enableQuestions("followupQuestions");
  client.enableQuestions("followupQuestions");
  const newest = `${all},followupQuestions`;
  expect(await poll()).toEqual([newest, all]);
  expect(await poll()).toEqual([all]);
  known.push("followupQuestions", "conflictPrecheck");
  scratch.advance(600_000);
  expect(await poll()).toEqual([`conflictPrecheck,${newest}`]);
});

const DIGEST = `sha256:${"b".repeat(64)}`;
const REPLY = {
  protocolVersion: 1,
  harnessDigest: DIGEST,
  supportedWorkflows: ["pickup"],
  ready: true,
};

type Greeted = Readonly<Record<string, unknown>>;
const says = (payload: Greeted) => ({ kind: "harness.handshake", payload });
const refuses = (code: string) => ({
  kind: "error",
  payload: { code, reason: "No", traceId: "trace-1" },
});
const pickups = says({ ...REPLY, questions: true });
const followups = says({ ...REPLY, followupQuestions: true });
const silent = says(REPLY);
const older = refuses("invalid-request");
const away = refuses("dependency-unavailable");

test.each([
  ["one that says so of both", pickups, followups, ["Q", "F"], true],
  ["one that is silent on them", silent, followups, [], true],
  ["an older one, which refuses the word", older, older, [], true],
  ["one that knows those of pickups only", pickups, older, ["Q"], true],
  ["one that cannot answer now", away, away, [], false],
  ["one that then cannot answer", pickups, away, ["Q"], false],
] as const)(
  "a host carries questions only for a harness that lets its agents ask: %s",
  async (_, onQuestions, onFollowups, taken, isKnown) => {
    const at = mkdtempSync(join(tmpdir(), "jig-takes-"));
    try {
      const program = join(at, "harness");
      const replies = JSON.stringify({ onQuestions, onFollowups });
      writeFileSync(
        program,
        `#!${process.execPath}\nconst line = (await Bun.stdin.stream().getReader().read()).value;\nconst { id, payload } = JSON.parse(new TextDecoder().decode(line));\nif (payload.questions === payload.followupQuestions) process.exit(3);\nconst { onQuestions, onFollowups } = ${replies};\nconsole.log(JSON.stringify({ ...(payload.questions ? onQuestions : onFollowups), v: 1, id: "reply", replyTo: id }));\n`,
      );
      chmodSync(program, 0o755);
      const words = { Q: "questions", F: "followupQuestions" } as const;
      expect(
        await questionsTaken({
          program,
          manifestDigest: DIGEST,
          packageDigest: DIGEST,
        }),
      ).toEqual({ words: taken.map((word) => words[word]), isKnown });
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  },
);

test("what a Hub took of a question holds no summary of its own", async () => {
  const [first] = await tell(() => undefined);
  assert(first);
  expect(first).not.toHaveProperty("summary");
  expect(first).not.toHaveProperty("patchDigest");
});
