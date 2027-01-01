// Scope: a dispatcher that ends after its agent answered and before the Hub has
// the result, through the installed programs, also while its disk is full. The
// next process publishes the result once, without a second run of the agent.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import type { FirstRun } from "./first-run-fixture.ts";
import { cutsOf } from "./first-run-fixture.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, withFirstRun } = firstRunOf(() => suite);

const answersOf = (world: FirstRun) =>
  join(world.cwd, "state", "publisher", "answers");
const readAnswers = (world: FirstRun) =>
  existsSync(answersOf(world)) ? readdirSync(answersOf(world)) : [];

const textOf = (issue: number) => `The sample, for ${issue}.\n`;

/** Every start of an agent for this issue that the host told of. */
const runsOf = (world: FirstRun, issue: number) =>
  world
    .events()
    .filter(
      ({ event, workId }) =>
        event === "started" && String(workId).endsWith(`:${issue}`),
    ).length;

/** The agent of `issue` answers while the disk is full. */
async function answerRefused(world: FirstRun, issue: number) {
  world.openIssue(issue);
  plan(world, textOf(issue));
  const letGo = world.refuseWrites({ code: "ENOSPC" }, "answer");
  await world.dispatch(issue);
  await world.event("waiting-for-disk", issue);
  return letGo;
}

async function expectPublishedOnce(
  world: FirstRun,
  issue: number,
  published: number,
) {
  await world.event("released", issue);
  expect(world.attempts(issue)).toEqual(["completed"]);
  expect(runsOf(world, issue)).toBe(1);
  expect(world.effects(issue)).toEqual([
    "1 launch settled",
    "1 git.push confirmed-applied",
    "1 forge.write confirmed-applied",
  ]);
  const { pushes, pulls } = world.forge;
  expect([pushes, pulls.length]).toEqual([published, published]);
  expect(world.unpublished()).toEqual([]);
}

test.skipIf(isSkipped)(
  "a result that a full disk refused outlives a restart, a kill and what is decided meanwhile",
  async () => {
    await withFirstRun(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");

        // The dispatcher is stopped in order, and starts once there is room.
        const restarted = await answerRefused(world, 12);
        world.restartUnit();
        restarted();
        await world.event("recovered", 12);
        world.approve(await world.waiting(12, "approval"));
        await expectPublishedOnce(world, 12, 1);

        const killed = await answerRefused(world, 13);
        const answers = answersOf(world);
        const [answer] = readdirSync(answers);
        expect(answer).toBeDefined();
        const draft = join(answers, `${answer}.next`);
        const unrelated = join(answers, "unrelated.next");
        await world.duringRestart(() => {
          killed();
          // The process may die between writing and renaming an oversized
          // second answer. It must leave the saved first answer readable.
          writeFileSync(draft, "unfinished");
          writeFileSync(unrelated, "unrelated");
        });
        await world.event("recovered", 13);
        expect(existsSync(draft)).toBe(false);
        expect(existsSync(unrelated)).toBe(true);
        rmSync(unrelated);
        world.approve(await world.waiting(13, "approval"));
        await expectPublishedOnce(world, 13, 2);

        const held = await answerRefused(world, 14);
        await world.duringRestart(async () => {
          held();
          await world.control("hold", 14);
        });
        world.approve(await world.waiting(14, "approval"));
        await world.waiting(14, "release");
        expect([forge.pushes, forge.pulls.length]).toEqual([2, 2]);
        await world.control("release", 14);
        await expectPublishedOnce(world, 14, 3);

        const stopped = await answerRefused(world, 15);
        await world.duringRestart(async () => {
          stopped();
          await world.control("stop", 15);
        });
        await world.event("released", 15);
        expect(world.attempts(15)).toEqual(["released:stopped"]);

        // Its lease ran out before the dispatcher was back.
        const lapsed = await answerRefused(world, 16);
        await world.duringRestart(() => {
          lapsed();
          world.expireLease();
        });
        await world.event("released", 16);
        expect(world.attempts(16)[0]).toBe("released:host-shutdown");
        expect([forge.pushes, forge.pulls.length]).toEqual([3, 3]);
        for (const issue of [15, 16])
          expect(world.unpublished()).toContainEqual(
            expect.stringContaining(`+The sample, for ${issue}.`),
          );
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a dispatcher killed at every step from the answer to the Hub's record publishes the result once",
  async () => {
    await withFirstRun(async (world, serve) => {
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(12);
        plan(world, textOf(12));
        // The answer, then before and after the report of the exit and of the
        // result.
        const cuts = cutsOf([], "reserve").slice(0, 5);
        world.killAt(cuts);
        await world.dispatch(12);
        await world.throughCuts(cuts.length);
        world.approve(await world.waiting(12, "approval"));
        await eventually("every cut is made", () => !world.cutsLeft().length);
        await expectPublishedOnce(world, 12, 1);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a result without reserved room is saved once the disk has room again, and outlives a kill before the Hub has it",
  async () => {
    await withFirstRun(async (world, serve) => {
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        // After its first result a host has this directory, and no refusal of
        // it makes the dispatcher try to save the answer a third time.
        mkdirSync(join(world.cwd, "state", "unpublished"), { mode: 0o700 });
        // No reserve, and from the answer on no room for anything.
        world.refuseWrites({ code: "ENOSPC", only: "^publisher/answers" });
        const letGo = await answerRefused(world, 12);
        await world.event("answer-room-unavailable", 12);
        expect(readAnswers(world)).toEqual([]);
        // Before and after the report of the exit, and before that of the
        // result.
        const cuts = cutsOf([], "reserve").slice(1, 4);
        world.killAt(cuts);
        letGo();
        await world.throughCuts(cuts.length);
        await world.event("recovered", 12);
        world.approve(await world.waiting(12, "approval"));
        await expectPublishedOnce(world, 12, 1);
        expect(readAnswers(world)).toEqual([]);
      });
    });
  },
  SLOW,
);
