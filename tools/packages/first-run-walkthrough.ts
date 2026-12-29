// Scope: what the walkthroughs of a first run share: an installed Hub and host
// whose first minutes are over, one agent's plan, and the suite of the test file.
import { hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  type FirstRun,
  openFirstRun,
  planChange,
  provisionHub,
  REPO,
} from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

export const SLOW = 240_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
export const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the first run");

/** The programs whose host joins with `slots`, whatever its limit is. */
const enrolling = (program: Program, slots: number): Program => ({
  ...program,
  enrollment(...place) {
    const programs = program.enrollment(...place);
    return {
      ...programs,
      join: () =>
        programs.join({
          role: "dispatcher",
          label: "runner",
          scope: { repositories: [REPO], queues: ["default"] },
          slots,
        }),
    };
  },
});

/** For the suite of one test file, which starts after the file is read. */
export function firstRunOf(getSuite: () => Suite) {
  const started = () =>
    agentLog(getSuite()).filter(({ event }) => event === "started").length;

  const plan = (
    world: FirstRun,
    ...change: [text: string, stays?: boolean, base?: string]
  ) => planChange(getSuite(), world, ...change);

  /** Everything set up, with the Hub's first minutes over. */
  async function withFirstRun(
    run: (
      world: FirstRun,
      serve: (
        walk: () => Promise<void>,
        options?: { crash?: boolean; clockOffsetMs?: number },
      ) => Promise<unknown>,
      program: Program,
    ) => Promise<void>,
    baseBranch?: string,
    extra?: Parameters<typeof openFirstRun>[3],
    enrolledSlots = 1,
  ) {
    await withProgram(async (program: Program) => {
      const { clock } = program;
      await using world = await openFirstRun(
        getSuite(),
        enrolling(program, enrolledSlots),
        {},
        extra,
      );
      const { sources } = world;
      if (baseBranch !== undefined)
        for (const repo of sources.github.repositories)
          Object.assign(repo, { baseBranch });
      await using anchor = await provisionAnchor(postgres ?? "");
      provisionHub(program, anchor, sources);
      clock.set(-HOLD_MS);
      await run(
        world,
        (walk, { clockOffsetMs = 0, ...options } = {}) =>
          program.serve(
            async (listeners) => {
              world.hubIsAt(listeners);
              clock.set(clockOffsetMs);
              await walk();
            },
            { ...world.apis.start, overrides: { sources }, ...options },
          ),
        program,
      );
    });
  }

  return { started, plan, withFirstRun };
}
