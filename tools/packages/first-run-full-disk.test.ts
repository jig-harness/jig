// Scope: a disk that takes no writes at the moment an agent finishes, through
// the installed programs. The finished work waits for the disk, the host says
// so and takes nothing new, the other attempt works on, and what was finished
// is published once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  type FirstRun,
  openFirstRun,
  type RefusedWrites,
} from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  isolatedAgents,
  planAgent,
  signalIsolatedAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

const SLOW = 300_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
const RUNNING = 21;
const LATER = 30;

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the full disk");

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

function plan({ forge }: FirstRun, text: string, stays = false) {
  const artifacts = [
    { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
    { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
  ];
  planAgent(suite, {
    files: {
      "a.patch": forge.patchOf(text, "main"),
      "pr.json": JSON.stringify({
        title: text.trim(),
        body: "Why.",
        draft: true,
      }),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "It is done.",
        artifacts,
        proposedBranch: "main",
      }),
    },
    stdout: USAGE_LINE,
    ...(stays ? { stays: "until signalled" } : {}),
  });
}

/** A host of three places, on which one agent works all the time. */
async function withRunning(walk: (world: FirstRun) => Promise<void>) {
  await withProgram(async (program: Program) => {
    const { config, clock } = program;
    const roomy: Program = {
      ...program,
      enrollment(...place) {
        const programs = program.enrollment(...place);
        const scope = {
          repositories: ["example-owner/sample"],
          queues: ["default"],
        };
        return {
          ...programs,
          join: () =>
            programs.join({
              role: "dispatcher",
              label: "runner",
              scope,
              slots: 4,
            }),
        };
      },
    };
    await using world = await openFirstRun(suite, roomy, {});
    const { sources } = world;
    const file = join(world.cwd, "host.json");
    const host = JSON.parse(readFileSync(file, "utf8"));
    host.limit = 3;
    for (const runner of host.runners) runner.slots = 3;
    writeFileSync(file, JSON.stringify(host));
    await using anchor = await provisionAnchor(postgres ?? "");
    writeFileSync(config.recoveryUrlFile, anchor.writer);
    writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
    program.run("provision", { sources });
    clock.set(-HOLD_MS);
    await program.serve(
      async (listeners) => {
        world.hubIsAt(listeners);
        clock.set(0);
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(RUNNING);
        plan(world, "Works on.\n", true);
        await dispatched(world, RUNNING);
        await agentEvent(suite, "staying");
        await walk(world);
      },
      { ...world.apis.start, overrides: { sources } },
    );
  });
}

/** The Hub may still read the issue. */
const dispatched = (world: FirstRun, issue: number) =>
  eventually(`issue ${issue} is dispatched`, () =>
    world.dispatch(issue).then(
      () => true,
      () => false,
    ),
  );

const workOf = (issue: number) => `The work of ${issue}.\n`;

/** The agent of `issue` finishes while the disk refuses writes. The answer lets
 * the disk take them again. */
async function finishRefused(
  world: FirstRun,
  issue: number,
  refused: RefusedWrites,
) {
  world.openIssue(issue);
  plan(world, workOf(issue));
  const letGo = world.refuseWrites(refused, "answer");
  try {
    await dispatched(world, issue);
    const { code } = await world.event("waiting-for-disk", issue);
    expect(String(code)).toMatch(/^(?:E|SQLITE_)[A-Z_]+$/);
    return letGo;
  } catch (error) {
    letGo();
    throw error;
  }
}

/** What is left of the finished work on the host's disk. */
function outputs(world: FirstRun) {
  const state = join(world.cwd, "state");
  return ["attempts", "unpublished"].flatMap((folder) =>
    existsSync(join(state, folder))
      ? readdirSync(join(state, folder)).flatMap((lease) => {
          const place = join(state, folder, lease);
          const file = folder === "attempts" ? join(place, "output") : place;
          return existsSync(join(file, "a.patch"))
            ? [readFileSync(join(file, "a.patch"), "utf8")]
            : [];
        })
      : [],
  );
}

/** `earlier` is how many results were published before this one. */
async function publishOnce(world: FirstRun, issue: number, earlier = 0) {
  const { forge } = world;
  world.approve(await world.waiting(issue, "approval"));
  await world.event("released", issue);
  expect(world.attempts(issue)).toEqual(["completed"]);
  expect(world.effects(issue)).toEqual([
    "1 launch settled",
    "1 git.push confirmed-applied",
    "1 forge.write confirmed-applied",
  ]);
  expect([forge.pushes, forge.pulls.length]).toEqual([
    earlier + 1,
    earlier + 1,
  ]);
}

/** What the host says while the result of `issue` waits for its disk. */
async function saysFull(world: FirstRun, issue: number) {
  await eventually(`the host has no room because of ${issue}`, () => {
    const said = world.limits();
    return (
      said?.limitedBy === "disk" &&
      JSON.stringify(said.unplacedWork).includes(`:${issue}"`)
    );
  });
  expect(world.limits()).toMatchObject({
    usableSlots: 0,
    unplacedWork: [
      {
        workId: expect.stringContaining(String(issue)),
        reason: expect.stringMatching(/^The disk refuses to keep/),
      },
    ],
  });
}

const POINTS: readonly RefusedWrites[] = [
  // The publisher's copy of the repository. Only the first result makes it.
  { code: "ENOSPC", only: "^publisher/repositories" },
  // Every write, for want of space and as read only.
  { code: "ENOSPC" },
  { code: "EROFS" },
  // The move of the output, the journal and the prepared publication.
  { code: "EROFS", only: "^unpublished" },
  { code: "ENOSPC", only: "effects[.]sqlite" },
  { code: "EIO", only: "^publisher/publications" },
];

test.skipIf(isSkipped)(
  "a finished result waits out a full disk, whichever write it refuses, and is published once",
  async () => {
    await withRunning(async (world) => {
      const pid = world.mainPid();
      for (const [earlier, refused] of POINTS.entries()) {
        const issue = 40 + earlier;
        const before = world.refusedWrites().length;
        const letGo = await finishRefused(world, issue, refused);
        try {
          await saysFull(world, issue);
          if (earlier === 0) {
            world.openIssue(LATER);
            expect(await world.dispatch(LATER, 1)).toStartWith("hosts-busy:");
          }
          // Longer than one try.
          await eventually(
            `the writes of ${issue} are tried again`,
            () => world.refusedWrites().length > before + 1,
          );
          expect(world.attempts(issue)).toEqual([null]);
          expect(world.attempts(RUNNING)).toEqual([null]);
          expect(isolatedAgents(suite)).toHaveLength(1);
          expect(outputs(world)).toContain(
            world.forge.patchOf(workOf(issue), "main"),
          );
        } finally {
          letGo();
        }
        await world.event("disk-takes-writes", issue);
        await publishOnce(world, issue, earlier);
        expect(
          world
            .events()
            .filter(
              ({ event, workId }) =>
                event === "waiting-for-disk" &&
                String(workId).endsWith(`:${issue}`),
            ),
        ).toHaveLength(1);
      }
      // The same process, and it takes work again.
      expect(world.mainPid()).toBe(pid);
      expect(world.attempts(LATER)).toEqual([]);
      plan(world, workOf(LATER));
      await dispatched(world, LATER);
      await world.waiting(LATER, "approval");
      expect(world.attempts(RUNNING)).toEqual([null]);
      signalIsolatedAgent(suite);
      await world.waiting(RUNNING, "approval");
      expect(world.limits()?.limitedBy).not.toBe("disk");
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop, a hold and a restart count while and after a result waits for the disk",
  async () => {
    await withRunning(async (world) => {
      const { forge } = world;
      const [stopped, held] = [40, 41];
      const stoppedGo = await finishRefused(world, stopped, {
        code: "EROFS",
        only: "^unpublished",
      });
      try {
        await world.control("stop", stopped);
        await world.event("released", stopped);
      } finally {
        stoppedGo();
      }
      expect(world.attempts(stopped)).toEqual(["released:stopped"]);
      const { files } = await world.event("files-kept", stopped);
      expect(readFileSync(join(String(files), "a.patch"), "utf8")).toBe(
        forge.patchOf(workOf(stopped), "main"),
      );
      expect(world.attempts(RUNNING)).toEqual([null]);
      expect(isolatedAgents(suite)).toHaveLength(1);

      const heldGo = await finishRefused(world, held, { code: "ENOSPC" });
      try {
        await world.control("hold", held);
      } finally {
        heldGo();
      }
      await world.event("disk-takes-writes", held);
      const approval = await world.waiting(held, "approval");
      world.restartUnit();
      await world.event("recovered", held);
      world.approve(approval);
      await world.waiting(held, "release");
      await Bun.sleep(3_000);
      expect([forge.pushes, forge.pulls.length]).toEqual([0, 0]);
      await world.control("release", held);
      await world.event("released", held);
      expect(world.attempts(held)).toEqual(["completed"]);
      expect([forge.pushes, forge.pulls.length]).toEqual([1, 1]);
    });
  },
  SLOW,
);
