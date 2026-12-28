// Scope: what the walkthroughs of a pull request that is handed over share: an
// installed Hub and host, a dependency bot's pull request with a red check, and
// what the agent does about it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../plugin/shared/guards.ts";
import {
  openTracker,
  permissionAnswer,
  type Tracker,
} from "./after-merge-forge.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { type FirstRun, openFirstRun, REPO } from "./first-run-fixture.ts";
import type { Suite } from "./harness/suite.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { list } from "./hub-read-fixture.ts";
import { readHub } from "./hub-sources-fixture.ts";
import { plan, PULL } from "./repair-rounds-fixture.ts";
import { openReview, type Review } from "./repair-rounds-forge.ts";

/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
export const NUMBER = 41;
export const BRANCH = "bot/update-parser";

interface World extends FirstRun {
  readonly review: Review;
  readonly tracker: Tracker;
  tell(): Promise<void>;
  says(text: string): Promise<unknown>;
  /** The Hub's record of the pull request is so. */
  knows(what: string): Promise<unknown>;
  /** The bot makes its branch anew. */
  rebase(text: string): string;
}

/** For the suite of one test file, which starts after the file is read. */
export function takeoverOf(getSuite: () => Suite) {
  /** An installed Hub and host, and a bot's open pull request with a red check. */
  async function withBot(
    run: (
      world: World,
      serve: (
        walk: () => Promise<void>,
        options?: { crash: boolean },
      ) => Promise<unknown>,
    ) => Promise<void>,
    takeOverAuthors?: readonly string[],
  ) {
    await withProgram(async (program: Program) => {
      const { config, clock } = program;
      await using world = await openFirstRun(getSuite(), program, {
        approval: false,
      });
      const { forge, apis } = world;
      const { github } = world.sources;
      const sources = {
        ...world.sources,
        github: {
          ...github,
          repositories: github.repositories.map((repository) => ({
            ...repository,
            ...(takeOverAuthors ? { takeOverAuthors } : {}),
          })),
        },
      };
      forge.fork(BRANCH, "The sample, updated.\n");
      forge.pulls.push({
        number: NUMBER,
        draft: false,
        title: "Update the parser",
        body: "Made by a bot.",
        head: BRANCH,
        base: "main",
      });
      await using anchor = await provisionAnchor(
        process.env.JIG_HUB_POSTGRES_TEST_URL ?? "",
      );
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      program.run("provision", { sources });
      clock.set(-HOLD_MS);
      const tracker = openTracker(forge, REPO);
      tracker.open(NUMBER);
      writeFileSync(
        join(world.cwd, `issue-${NUMBER}.json`),
        JSON.stringify({
          number: NUMBER,
          state: "open",
          title: "Update the parser",
          body: "Made by a bot.",
          repository_url: `https://api.github.com/repos/${REPO}`,
          labels: [],
          pull_request: {},
        }),
      );
      const review = openReview({
        number: NUMBER,
        repo: REPO,
        base: () => forge.head("main"),
        head: () => forge.head(BRANCH),
        conflicts: () => forge.conflicts(BRANCH),
      });
      forge.graphql = review.graphql;
      apis.state.rest = (path) => {
        const asked = `repositories/${REPO_ID}/collaborators/`;
        return path.startsWith(asked)
          ? permissionAnswer(path.slice(asked.length).split("/")[0])
          : undefined;
      };
      const isOpen = () => tracker.openPulls().includes(NUMBER);
      apis.showPull(() => ({
        ...review.read(),
        ...(isOpen() ? {} : tracker.read(NUMBER)),
        number: NUMBER,
        author: { __typename: "Bot", login: "update-bot", databaseId: 77 },
        headRefName: BRANCH,
        headRepository: { databaseId: REPO_ID },
        isDraft: false,
        labels: list([]),
        witnessComments: list(tracker.comments(NUMBER)),
      }));
      review.check("FAILURE");
      const bot: World = Object.assign(world, {
        review,
        tracker,
        async tell() {
          review.publish(world.cwd, "##[error]It is red.");
          await world.tellOfPull(NUMBER);
        },
        knows: (what: string) =>
          eventually(
            what,
            () =>
              readHub(config.databasePath, (db) =>
                db
                  .query(
                    `SELECT 1 FROM source_item WHERE pr_number=? AND ${what}`,
                  )
                  .all(NUMBER),
              ).length > 0,
          ),
        says: (text: string) =>
          eventually(`Work says "${text}"`, async () => {
            const shown = await world.work(PULL);
            const payload = isRecord(shown) ? shown.payload : undefined;
            const row = isRecord(payload) ? payload.row : undefined;
            return isRecord(row) && String(row.reason).includes(text) && row;
          }),
        rebase(text: string) {
          const fresh = forge.fork("bot/fresh", text);
          forge.replaceBranch(BRANCH, fresh);
          forge.replaceBranch("bot/fresh");
          return fresh;
        },
      });
      let isEnrolled = false;
      await run(bot, (walk, options) =>
        program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(0);
            if (!isEnrolled) {
              await world.enroll();
              world.startUnit();
              await world.event("following");
              isEnrolled = true;
            }
            await walk();
          },
          { ...world.apis.start, overrides: { sources }, ...options },
        ),
      );
    });
  }

  const repairs = ({ forge }: World, text: string, stays = false) =>
    plan(
      getSuite(),
      { patch: forge.patchOf(text, BRANCH) },
      { checksPassed: true, unrelatedChecks: [] },
      stays,
    );

  const followsUp = (mergeSha: string, stays = false) =>
    plan(
      getSuite(),
      {
        "followup-verdict": JSON.stringify({
          mergeSha,
          settledArms: ["tracker", "deferrals"].map((armId) => ({
            armId,
            status: "settled",
          })),
          summary: "It is there.",
        }),
      },
      {},
      stays,
    );

  return { withBot, repairs, followsUp };
}
