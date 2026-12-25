// Scope: what the walkthroughs of a merge share: an installed Hub and host
// whose first minutes are over, pull requests that Jig opened, and the plans of
// the agents that follow a merge up.
import { isRecord } from "../../plugin/shared/guards.ts";
import { openTracker, type Tracker } from "./after-merge-forge.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  type FirstRun,
  openFirstRun,
  provisionHub,
  REPO,
} from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

export const SLOW = 420_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
export const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("what follows a merge");

export const pullId = (number: number) => `pull:github.com:1001:${number}`;

/** The one more issue that a follow-up files. */
export const FILED = {
  title: "Say even more",
  body: "Left for later.\n\nLeft over from #12, merged in #41.\n\nSuggested labels: docs",
};

export interface Merges extends FirstRun {
  readonly tracker: Tracker;
  /** Take an issue to its draft pull request, and return its number. */
  publish(issue: number): Promise<number>;
  /** Tell the Hub of a pull request, and wait until Work says `text` of it. */
  told(pull: number, text: string): Promise<void>;
  says(item: number | string, text: string): Promise<unknown>;
  approveFollowup(pull: number): Promise<void>;
}

const WITH_APPROVAL = { followupApproval: true };

/** For the suite of one test file, which starts after the file is read. */
export function mergesOf(getSuite: () => Suite) {
  /** What the agent leaves, at once or when it is told to. */
  function plan(
    artifacts: Readonly<Record<string, string>>,
    fields: object = {},
    stays = false,
  ) {
    const kinds = Object.keys(artifacts);
    planAgent(getSuite(), {
      files: {
        ...artifacts,
        "jig-result.json": JSON.stringify({
          schema: "jig-worker-result/v1",
          summary: "Did it.",
          artifacts: kinds.map((kind) => ({
            artifactId: kind,
            kind,
            relativePath: kind,
          })),
          ...fields,
        }),
      },
      stdout: USAGE_LINE,
      ...(stays ? { stays: "until signalled" } : {}),
    });
  }

  /** A follow-up of `issue` that comments, closes it and files one more. */
  function planFollowup(
    mergeSha: string,
    issue: number,
    { stays = false, files = ["Say even more"] } = {},
  ) {
    const item = { sourceInstanceId: REPO, itemId: String(issue) };
    plan(
      {
        "followup-verdict": JSON.stringify({
          mergeSha,
          settledArms: [
            { armId: "tracker", status: "settled" },
            { armId: "deferrals", status: "settled" },
          ],
          summary: "All of it is there.",
        }),
        "tracker-update": JSON.stringify({
          updates: [
            { ...item, action: "state-transition", state: "closed" },
            {
              ...item,
              itemId: "999",
              action: "state-transition",
              state: "closed",
            },
            {
              ...item,
              sourceInstanceId: "outside/other",
              action: "create-followup",
              title: "Outside",
              comment: "Cross-repository instruction",
            },
            { ...item, action: "label-set", labels: ["done"] },
            { ...item, action: "comment", comment: `Merged for #${issue}.` },
            ...files.map((title) => ({
              ...item,
              action: "create-followup",
              title,
              comment: "Left for later.",
              labels: ["docs"],
            })),
          ],
        }),
      },
      {},
      stays,
    );
  }

  /** Everything set up, with the Hub's first minutes over. */
  async function withMerges(
    run: (
      world: Merges,
      serve: (
        walk: () => Promise<void>,
        options?: { crash?: boolean; clockOffsetMs?: number },
      ) => Promise<unknown>,
    ) => Promise<void>,
    baseBranch = "main",
    publisher: object = WITH_APPROVAL,
  ) {
    await withProgram(async (program: Program) => {
      const { clock } = program;
      await using world = await openFirstRun(getSuite(), program, publisher);
      const { forge, apis, sources } = world;
      if (baseBranch !== "main") {
        forge.fork(baseBranch, "The integration branch.\n");
        for (const repo of sources.github.repositories)
          Object.assign(repo, { baseBranch });
      }
      await using anchor = await provisionAnchor(postgres ?? "");
      provisionHub(program, anchor, sources);
      const tracker = openTracker(forge, REPO);
      apis.showPulls(tracker.read, tracker.openPulls);
      const says = (item: number | string, text: string) =>
        eventually(`Work says "${text}" of ${item}`, async () => {
          const shown = await world.work(item);
          const payload = isRecord(shown) ? shown.payload : undefined;
          const row = isRecord(payload) ? payload.row : undefined;
          return isRecord(row) && String(row.reason).includes(text) && row;
        });
      const merges: Merges = Object.assign(world, {
        tracker,
        says,
        async told(pull: number, text: string) {
          await world.tellOfPull(pull);
          await says(pullId(pull), text);
        },
        async publish(issue: number) {
          world.openIssue(issue);
          tracker.open(issue);
          apis.state.base = forge.head("main");
          apis.state.branches = { [baseBranch]: forge.head(baseBranch) };
          const text = `The sample, for ${issue}.`;
          plan(
            {
              patch: forge.patchOf(`${text}\n`, baseBranch),
              "pr-draft": JSON.stringify({
                title: text,
                body: "Why.",
                draft: true,
              }),
            },
            { proposedBranch: "main" },
          );
          await world.dispatch(issue);
          world.approve(await world.waiting(issue, "approval"));
          await world.event("released", issue);
          return forge.pulls.at(-1)?.number ?? 0;
        },
        async approveFollowup(pull: number) {
          world.approve(await world.waiting(pullId(pull), "approval"));
        },
      });
      let isEnrolled = false;
      await run(merges, (walk, { clockOffsetMs = 0, ...options } = {}) => {
        if (!isEnrolled) clock.set(clockOffsetMs - HOLD_MS);
        return program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(clockOffsetMs);
            if (!isEnrolled) {
              await world.enroll();
              world.startUnit();
              await world.event("following");
              isEnrolled = true;
            }
            await walk();
          },
          { ...world.apis.start, overrides: { sources }, ...options },
        );
      });
    });
  }

  return { plan, planFollowup, withMerges };
}
