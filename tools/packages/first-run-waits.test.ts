// Scope: what the result of a first run waits for, through the installed
// programs: its owner's approval, also across restarts, and a token of the
// forge that lives long enough.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { TOKENS } from "./hub-sources-fixture.ts";
import { tokenIssuer, tokenRenewer } from "./token-issuer-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, started, withFirstRun } = firstRunOf(() => suite);

test.skipIf(isSkipped)(
  "a result that waits for approval outlives a restart of the dispatcher",
  async () => {
    await withFirstRun(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");

        // It is approved after two restarts.
        world.openIssue(12);
        plan(world, "The sample, approved after.\n");
        await world.dispatch(12);
        await world.waiting(12, "approval");
        await world.whileStopped(() => undefined);
        await world.event("recovered", 12);
        await world.waiting(12, "approval");
        world.restartUnit();
        await world.event("recovered", 12, 2);
        const proposal = await world.waiting(12, "approval");
        expect(world.locks(12).length).toBeGreaterThan(0);
        expect(forge.pushes).toBe(0);
        world.approve(proposal);
        await world.event("released", 12);
        expect(started()).toBe(1);

        // It is approved while no dispatcher runs.
        world.openIssue(13);
        plan(world, "The sample, approved between.\n");
        await world.dispatch(13);
        const between = await world.waiting(13, "approval");
        await world.whileStopped(() => world.approve(between));
        await world.event("released", 13);

        for (const issue of [12, 13]) {
          expect(world.attempts(issue)).toEqual(["completed"]);
          expect(world.effects(issue)).toEqual([
            "1 launch settled",
            "1 git.push confirmed-applied",
            "1 forge.write confirmed-applied",
          ]);
        }
        expect(started()).toBe(1);
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toHaveLength(2);
        expect(world.unpublished()).toEqual([]);

        // It is stopped while no dispatcher runs.
        world.openIssue(14);
        plan(world, "The sample, stopped between.\n");
        await world.dispatch(14);
        await world.waiting(14, "approval");
        await world.whileStopped(() => world.control("stop", 14));
        await world.event("released", 14);
        expect(world.attempts(14)).toEqual(["released:stopped"]);
        expect(forge.pushes).toBe(2);
      });
    });
  },
  SLOW,
);

/** Longer than the minute in which a token starts nothing more. */
const TOKEN_MS = 75_000;

test.skipIf(isSkipped)(
  "outlive every token while a timer renews them, and wait when none does",
  async () => {
    await withFirstRun(async (world, serve, program) => {
      const { apis, forge, sources } = world;
      const app = tokenIssuer(program.clock.now);
      app.lifeMs = TOKEN_MS;
      const files = {
        registry: sources.registryTokenFile,
        github: sources.github.tokenFile,
        publisher: world.publisherToken,
      };
      const renewer = tokenRenewer(
        program.cwd,
        app,
        apis.start.env.JIG_TEST_SOURCES_URL,
        Object.entries(files).map(([name, file]) => ({
          file,
          repositories: [name],
          permissions: { contents: name === "publisher" ? "write" : "read" },
        })),
      );
      const renew = () =>
        renewer.renew({ preloads: [join(program.cwd, "clock.js")] });
      /** What a token that still lives was made for. */
      const purpose = (token: string) => {
        const found = app.issued.find((one) => one.token === token);
        return found && app.isLive(token)
          ? (found.asked as { repositories: string[] }).repositories[0]
          : undefined;
      };
      apis.state.app = app.answer;
      apis.state.standsFor = (authorization) => {
        if (authorization?.includes(TOKENS.linear)) return authorization;
        const name = purpose(authorization?.replace("Bearer ", "") ?? "");
        return name === "registry" || name === "github"
          ? `Bearer ${TOKENS[name]}`
          : null;
      };
      forge.isKnown = (token) => purpose(token) === "publisher";

      const runs = [await renew()];
      expect(runs[0]).toMatchObject({ exitCode: 0, stderr: "" });
      const stop = new AbortController();
      const timer = (async () => {
        while (!stop.signal.aborted) {
          await Bun.sleep(10_000);
          runs.push(await renew());
        }
      })();
      const logs = await serve(async () => {
        // The Hub's first minutes went by at once, and the tokens with them.
        runs.push(await renew());
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(12);
        plan(world, "The sample, and more.\n");
        await world.dispatch(12);
        const proposal = await world.waiting(12, "approval");

        forge.afterPush = () => world.control("hold", 12);
        world.approve(proposal);
        await world.waiting(12, "release");
        expect(forge.pushes).toBe(1);

        // Nothing renews them now, between the push and the pull request, and
        // the time that they live passes.
        app.refuses = 500;
        program.clock.set(TOKEN_MS);
        await eventually(
          "the end of the last",
          () => app.issued.every(({ token }) => !app.isLive(token)),
          TOKEN_MS,
        );
        await world.control("release", 12);
        const { waiting } = await world.waiting(12, "forge");
        expect(waiting?.reason).toMatch(/^The forge token ends at 20/);
        await Bun.sleep(15_000);
        expect(world.proposals()[0]?.waiting?.for).toBe("forge");
        expect(forge.pulls).toEqual([]);

        app.refuses = undefined;
        await world.event("released", 12);
        expect(world.attempts(12)).toEqual(["completed"]);
        expect(world.effects(12)).toEqual([
          "1 launch settled",
          "1 git.push confirmed-applied",
          "1 forge.write confirmed-applied",
        ]);
        expect(forge.pulls).toHaveLength(1);
        expect(forge.pushes).toBe(1);
      });
      stop.abort();
      await timer;
      const failed = runs.filter(({ exitCode }) => exitCode !== 0);
      expect(failed.length).toBeGreaterThan(0);
      for (const { stderr } of failed) {
        expect(stderr).toContain('"reason":"GitHub answered 500"');
        expect(stderr).toMatch(/"currentTokenEndsAt":"20/);
      }
      expect(JSON.stringify([logs, runs, world.output()])).not.toMatch(
        /ghs_|PRIVATE KEY|eyJ/,
      );
    });
  },
  SLOW,
);
