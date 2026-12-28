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

const SLOW = 240_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
const FINISHED = 12;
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

/** A host of three places, on which one agent still works when the other one
 * finishes and `refused` begins. */
async function withFullDisk(
  refused: RefusedWrites,
  walk: (world: FirstRun, letGo: () => void) => Promise<void>,
) {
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
        world.openIssue(FINISHED);
        plan(world, "The finished work.\n");
        const letGo = world.refuseWrites(refused, "answer");
        try {
          await dispatched(world, FINISHED);
          const { code } = await world.event("waiting-for-disk", FINISHED);
          expect(String(code)).toMatch(/^(?:E|SQLITE_)[A-Z_]+$/);
          await walk(world, letGo);
        } finally {
          letGo();
        }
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

const count = (world: FirstRun, event: string) =>
  world.events().filter((logged) => logged.event === event).length;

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

async function publishOnce(world: FirstRun) {
  const { forge } = world;
  world.approve(await world.waiting(FINISHED, "approval"));
  await world.event("released", FINISHED);
  expect(world.attempts(FINISHED)).toEqual(["completed"]);
  expect(world.effects(FINISHED)).toEqual([
    "1 launch settled",
    "1 git.push confirmed-applied",
    "1 forge.write confirmed-applied",
  ]);
  expect([forge.pushes, forge.pulls.length]).toEqual([1, 1]);
}

const POINTS: readonly (readonly [string, RefusedWrites])[] = [
  ["every write, for want of space", { code: "ENOSPC" }],
  ["every write, as read only", { code: "EROFS" }],
  ["the move of the output", { code: "EROFS", only: "^unpublished" }],
  ["the journal", { code: "ENOSPC", only: "effects[.]sqlite" }],
  [
    "the copy of the repository",
    { code: "ENOSPC", only: "^publisher/repositories" },
  ],
  ["the prepared record", { code: "EIO", only: "^publisher/publications" }],
];

test.skipIf(isSkipped).each(POINTS)(
  "a finished result waits out a disk that refuses %s",
  async (_point, refused) => {
    await withFullDisk(refused, async (world, letGo) => {
      const pid = world.mainPid();
      // Longer than one try, and nothing new begins.
      world.openIssue(LATER);
      plan(world, "Later.\n");
      await eventually(
        "the host has no room",
        () => world.limits()?.limitedBy === "disk",
      );
      expect(await world.dispatch(LATER, 1)).toStartWith("hosts-busy:");
      await Bun.sleep(7_000);
      expect(world.refusedWrites().length).toBeGreaterThan(1);
      expect(world.attempts(FINISHED)).toEqual([null]);
      expect(world.attempts(RUNNING)).toEqual([null]);
      expect(world.attempts(LATER)).toEqual([]);
      expect(isolatedAgents(suite)).toHaveLength(1);
      expect(outputs(world)).toContain(
        world.forge.patchOf("The finished work.\n", "main"),
      );
      expect(count(world, "waiting-for-disk")).toBe(1);
      expect(world.limits()).toMatchObject({
        limitedBy: "disk",
        usableSlots: 0,
        unplacedWork: [
          {
            workId: expect.stringContaining(String(FINISHED)),
            reason: expect.stringMatching(/^The disk refuses to keep/),
          },
        ],
      });

      letGo();
      await world.event("disk-takes-writes", FINISHED);
      await publishOnce(world);
      // The same process, and it takes work again.
      expect(world.mainPid()).toBe(pid);
      await dispatched(world, LATER);
      await world.waiting(LATER, "approval");
      expect(world.attempts(RUNNING)).toEqual([null]);
      signalIsolatedAgent(suite);
      await world.waiting(RUNNING, "approval");
      expect(count(world, "started")).toBe(3);
      expect(world.limits()?.limitedBy).not.toBe("disk");
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a result that waited for the disk outlives a restart, once the Hub has it",
  async () => {
    await withFullDisk({ code: "ENOSPC" }, async (world, letGo) => {
      letGo();
      await world.waiting(FINISHED, "approval");
      world.restartUnit();
      await world.event("recovered", FINISHED);
      await publishOnce(world);
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a hold that comes while the disk is full keeps the result from being pushed",
  async () => {
    await withFullDisk({ code: "ENOSPC" }, async (world, letGo) => {
      await world.control("hold", FINISHED);
      letGo();
      await world.event("disk-takes-writes", FINISHED);
      const { forge } = world;
      world.approve(await world.waiting(FINISHED, "approval"));
      await world.waiting(FINISHED, "release");
      await Bun.sleep(3_000);
      expect([forge.pushes, forge.pulls.length]).toEqual([0, 0]);
      await world.control("release", FINISHED);
      await world.event("released", FINISHED);
      expect([forge.pushes, forge.pulls.length]).toEqual([1, 1]);
      expect(world.attempts(FINISHED)).toEqual(["completed"]);
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop that comes while the disk is full publishes nothing and keeps the files",
  async () => {
    await withFullDisk(
      { code: "EROFS", only: "^unpublished" },
      async (world, letGo) => {
        const { forge } = world;
        await world.control("stop", FINISHED);
        await world.event("released", FINISHED);
        letGo();
        expect(world.attempts(FINISHED)).toEqual(["released:stopped"]);
        expect(outputs(world)).toContain(
          forge.patchOf("The finished work.\n", "main"),
        );
        expect([forge.pushes, forge.pulls.length]).toEqual([0, 0]);
        expect(world.attempts(RUNNING)).toEqual([null]);
        expect(isolatedAgents(suite)).toHaveLength(1);
      },
    );
  },
  SLOW,
);
