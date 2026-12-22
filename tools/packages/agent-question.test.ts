// Scope: an agent's question from the attempt that asks to the attempt that
// has the answer, through the installed Hub, dispatcher and harness
// (docs/adr/ADR-0036), with the dispatcher killed on the way.
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ViewerInboxItem } from "../../packages/protocol/src/contract/entry.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import { type FirstRun, openFirstRun } from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog, planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { questionOf } from "./hub-question-fixture.ts";
import { readHub } from "./hub-sources-fixture.ts";

const SLOW = 240_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
const RESULT = "/v1/work/result";
const FRONT_SECRET = "installed-question-fixture-front-secret";
const ORIGIN = "https://viewer.example.test";

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("an agent's question");

let suite: Suite;
beforeAll(async () => {
  if (!isSkipped) suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

const planQuestion = () =>
  planAgent(suite, {
    files: {
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        question: questionOf(),
      }),
    },
    stdout: USAGE_LINE,
  });

const planPatch = (world: FirstRun, text: string) =>
  planAgent(suite, {
    files: {
      "a.patch": world.forge.patchOf(text, "main"),
      "pr.json": JSON.stringify({ title: "Typed", body: "Why.", draft: true }),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Said more.",
        artifacts: [
          { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
          { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
        ],
        proposedBranch: "main",
      }),
    },
    stdout: USAGE_LINE,
  });

/** What the agent of the last plan was told. */
const told = () =>
  agentLog(suite)
    .filter(({ event }) => event === "started")
    .map(({ input }) => String(input));

/** The owner in their browser, behind the front. */
function viewer(feedUrl: string) {
  const proof = {
    "x-jig-front-secret": FRONT_SECRET,
    "x-jig-viewer": "owner@example.com",
    "x-jig-hub-questions": "1",
    "Content-Type": "application/json",
  };
  async function ask<T>(
    path: string,
    kind: string,
    payload: object,
    more = {},
  ) {
    const response = await fetch(`${feedUrl}${path}`, {
      method: "POST",
      headers: { ...proof, ...more },
      body: JSON.stringify({ kind, v: 1, id: crypto.randomUUID(), payload }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { payload: T }).payload;
  }
  return {
    async question(workId: string) {
      const { inbox } = await ask<{ inbox: ViewerInboxItem[] }>(
        "/feed/snapshot",
        "viewer.snapshot",
        { views: ["work", "inbox"] },
      );
      return inbox.find((item) => item.decision && item.workId === workId)
        ?.decision;
    },
    async answer(payload: object) {
      const { csrfToken } = await ask<{ csrfToken: string }>(
        "/feed/hello",
        "viewer.hello",
        { clientKind: "browser", protocolVersions: [1] },
      );
      await ask("/feed/work/answer", "work.answer", payload, {
        Origin: ORIGIN,
        "X-Jig-Csrf": csrfToken,
      });
    },
  };
}

test.skipIf(isSkipped)(
  "an agent asks, a person answers, and the next attempt has the answer",
  async () => {
    await withProgram(async (program) => {
      const { config, clock } = program;
      await using world = await openFirstRun(suite, program);
      const { sources, forge } = world;
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      program.run("provision", { sources });
      clock.set(-HOLD_MS);
      const serve = (walk: () => Promise<void>, overrides: object = {}) =>
        program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(0);
            await walk();
          },
          { ...world.apis.start, overrides: { sources, ...overrides } },
        );

      // The Hub does not permit this host, so its agent is told nothing, and
      // its question ends as a failed attempt.
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(12);
        planQuestion();
        await world.dispatch(12);
        await world.event("released", 12);
        expect(told()).toHaveLength(1);
        expect(told()[0]).not.toMatch(/question for a person|--may-ask/);
        expect(world.attempts(12)).toEqual(["failed"]);
        expect(await world.event("finished", 12)).toMatchObject({
          state: "failed",
          reason: expect.stringContaining(questionOf().call.question),
        });
      });

      const dashboardApprovalHosts = readHub(config.databasePath, (db) =>
        db
          .query(
            "SELECT DISTINCT entity FROM event_record WHERE family='enrollment'",
          )
          .values()
          .flat(),
      );
      const frontSecretFile = join(program.cwd, "front-secret");
      writeFileSync(frontSecretFile, FRONT_SECRET, { mode: 0o600 });
      let feedUrl = "";
      await program.serve(
        async (listeners) => {
          world.hubIsAt(listeners);
          feedUrl = listeners.feed;
          clock.set(0);
          const owner = viewer(feedUrl);
          const workId = "issue:github.com:1001:13";
          world.openIssue(13);
          planQuestion();
          // Killed when the agent has just ended, before the question is told,
          // once it was, and before the lease is given back.
          const asked = { path: RESULT, has: '"outcome":"asked"' };
          world.killAt([
            { path: "/v1/effect/reconcile", has: "launch-exited" },
            asked,
            { ...asked, after: true },
            { path: "/v1/lease/release" },
          ]);
          await world.dispatch(13);
          await world.throughCuts(4);
          await world.event("released", 13);
          expect(told()).toHaveLength(1);
          expect(told()[0]).toContain("--may-ask");
          expect(world.effects(13)).toEqual(["1 launch settled"]);
          expect(world.attempts(13)).toHaveLength(1);
          expect(
            readHub(config.databasePath, (db) =>
              db
                .query(
                  "SELECT request_id FROM control_request WHERE request_id LIKE 'question:%'",
                )
                .values(),
            ),
          ).toHaveLength(1);
          expect(forge.pushes).toBe(0);

          const waiting = await eventually("the question", () =>
            owner.question(workId),
          );
          assert(waiting);
          planPatch(world, "Typed rows.\n");
          await owner.answer({
            workId,
            expectedOccurrenceId: waiting.occurrenceId,
            questionDigest: waiting.questionDigest,
            option: "B",
            note: "Typed rows, please.",
            idempotencyKey: crypto.randomUUID(),
          });
          await world.waiting(13, "approval");
          const [prompt = ""] = told();
          expect(prompt).toContain('"option":"B"');
          expect(prompt).toContain('"note":"Typed rows, please."');
          expect(prompt).toContain('"decidedBy":"person"');
          expect(forge.pushes).toBe(0);
        },
        {
          ...world.apis.start,
          overrides: {
            sources,
            dashboardOrigin: ORIGIN,
            dashboardApprovalHosts,
            agentQuestions: true,
            authMode: "both",
            frontSecretFile,
          },
        },
      );
    });
  },
  SLOW,
);
