// Scope: shared setup for the full-disk walkthroughs through the installed
// programs: a three-slot host with one running agent, full-disk write refusal,
// and shortened disk-wait retry pauses.
import { expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  type FirstRun,
  openFirstRun,
  type RefusedWrites,
} from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentEvent, planAgent, USAGE_LINE } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

export const SLOW = 300_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
export const RUNNING = 21;
export const LATER = 30;

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
export const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the full disk");

export function plan(
  suite: Suite,
  { forge }: FirstRun,
  text: string,
  stays = false,
) {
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

/** The Hub may still read the issue. */
export const dispatched = (world: FirstRun, issue: number) =>
  eventually(`issue ${issue} is dispatched`, () =>
    world.dispatch(issue).then(
      () => true,
      () => false,
    ),
  );

export const workOf = (issue: number) => `The work of ${issue}.\n`;

/** A host of three places, on which one agent works all the time. */
export async function withRunning(
  suite: Suite,
  walk: (world: FirstRun) => Promise<void>,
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
    await using world = await openFirstRun(
      suite,
      roomy,
      {},
      undefined,
      1,
      true,
    );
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
        plan(suite, world, "Works on.\n", true);
        await dispatched(world, RUNNING);
        await agentEvent(suite, "staying");
        await walk(world);
      },
      { ...world.apis.start, overrides: { sources } },
    );
  });
}

/** The agent of `issue` finishes while the disk refuses writes. The answer lets
 * the disk take them again. */
export async function finishRefused(
  suite: Suite,
  world: FirstRun,
  issue: number,
  refused: RefusedWrites,
) {
  world.openIssue(issue);
  plan(suite, world, workOf(issue));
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
export function outputs(world: FirstRun) {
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
export async function publishOnce(world: FirstRun, issue: number, earlier = 0) {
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
export async function saysFull(world: FirstRun, issue: number) {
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
