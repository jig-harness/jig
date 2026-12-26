// Scope: an installed Hub, enrolled dispatcher and loopback forge with one
// managed pull request ready for a repair round.
import { isRecord } from "../../plugin/shared/guards.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  type FirstRun,
  openFirstRun,
  provisionHub,
  REPO,
} from "./first-run-fixture.ts";
import type { Try } from "./harness/agent-program.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { agentLog, planAgent, USAGE_LINE } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { openReview, type Review } from "./repair-rounds-forge.ts";

export const SLOW = 420_000;
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
export const ISSUE = 12;
export const BRANCH = `jig/issue-${ISSUE}-1`;
export const PULL = "pull:github.com:1001:41";

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
export const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the repair rounds");

type Json = Record<string, unknown>;

/** What the agent leaves, at once or when it is told to. */
export function plan(
  suite: Suite,
  artifacts: Readonly<Record<string, string>>,
  fields: Json,
  stays: boolean,
  tries: readonly Try[] = [],
) {
  const names: Record<string, string> = {
    patch: "a.patch",
    "pr-draft": "pr.json",
    "review-reply": "replies.json",
    "followup-verdict": "verdict.json",
  };
  const kinds = Object.keys(artifacts);
  planAgent(suite, {
    tries,
    files: {
      ...Object.fromEntries(
        kinds
          .filter((kind) => artifacts[kind])
          .map((kind) => [names[kind], artifacts[kind]]),
      ),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Did it.",
        artifacts: kinds.map((kind) => ({
          artifactId: kind,
          kind,
          relativePath: names[kind],
        })),
        ...fields,
      }),
    },
    stdout: USAGE_LINE,
    ...(stays ? { stays: "until signalled" } : {}),
  });
}

/** A round that repairs the checks with this text. */
export const planRepair = (
  suite: Suite,
  { forge }: FirstRun,
  text: string,
  stays = false,
) =>
  plan(
    suite,
    { patch: forge.patchOf(text, BRANCH) },
    { checksPassed: true, unrelatedChecks: [] },
    stays,
  );

/** A round that resolves a conflict in the README with this text, in the merge
 * that the harness started for it. `first` runs before that. */
export const planResolution = (
  suite: Suite,
  text: string,
  { first = "", stays = false } = {},
) =>
  plan(suite, { patch: "" }, { checksPassed: true }, stays, [
    {
      run: [
        ...["/bin/sh", "-ec"],
        `${first}
git rev-parse --verify --quiet MERGE_HEAD >/dev/null
grep -q '^<<<<<<< ' README.md
printf '%s\\n' "$1" > README.md
git add README.md
git diff --cached --binary HEAD -- > ../output/a.patch`,
        ...["resolve", text],
      ],
    },
  ]);

/** A round that answers one thread, with or without a change. */
export const planAnswer = (
  suite: Suite,
  { forge }: FirstRun,
  threadId: string,
  reply: string,
  { text, stays = false }: { text?: string; stays?: boolean } = {},
) =>
  plan(
    suite,
    {
      ...(text ? { patch: forge.patchOf(text, BRANCH) } : {}),
      "review-reply": JSON.stringify({
        replies: [{ threadId, threadRevision: 1, body: reply }],
      }),
    },
    {
      threadOutcomes: [
        {
          threadId,
          threadRevision: 1,
          disposition: text ? "fixed" : "replied",
        },
      ],
      summaryOutcomes: [],
    },
    stays,
  );

export interface Rounds extends FirstRun {
  readonly review: Review;
  /** Tell the Hub and the host's `gh` how the pull request is now. */
  tell(log?: string): Promise<void>;
  /** What Work says of the pull request once it says `text`. */
  says(text: string): Promise<Json>;
  approveRound(): Promise<void>;
  readonly program: Program;
}

/** Everything set up, with one open pull request that Jig made. */
export async function withPull(
  suite: Suite,
  run: (
    world: Rounds,
    serve: (
      walk: (listeners: { auth: string; feed: string }) => Promise<void>,
      options?: { crash?: boolean; overrides?: object; preload?: string },
    ) => Promise<unknown>,
  ) => Promise<void>,
  publisher: {
    approval?: boolean;
    resolveThreads?: string[];
    dashboardApproval?: boolean;
  } = {},
  baseBranch = "main",
) {
  await withProgram(async (program: Program) => {
    const { clock } = program;
    await using world = await openFirstRun(suite, program, publisher);
    const { forge, apis, sources } = world;
    const base =
      baseBranch === "main"
        ? forge.baseSha
        : forge.fork(baseBranch, "The integration branch.\n");
    if (baseBranch !== "main") {
      // Each round reads the managed base, and a test may set it back to main.
      apis.state.branches = { main: forge.baseSha, [baseBranch]: base };
      for (const repo of sources.github.repositories)
        Object.assign(repo, { baseBranch });
    }
    await using anchor = await provisionAnchor(postgres ?? "");
    provisionHub(program, anchor, sources);
    clock.set(-HOLD_MS);
    const review = openReview({
      number: 41,
      repo: REPO,
      base: () => forge.head(baseBranch),
      baseBranch,
      head: () => forge.head(BRANCH),
      conflicts: () => forge.conflicts(BRANCH, baseBranch),
    });
    forge.graphql = review.graphql;
    const row = async () => {
      const shown = await world.work(PULL);
      const payload = isRecord(shown) ? shown.payload : undefined;
      const found = isRecord(payload) ? payload.row : undefined;
      return isRecord(found) ? found : {};
    };
    const rounds: Rounds = Object.assign(world, {
      review,
      program,
      async tell(log = "##[error]It is red.") {
        review.publish(world.cwd, log);
        await world.tellOfPull(41);
      },
      says: (text: string) =>
        eventually(`Work says "${text}"`, async () => {
          const found = await row();
          return String(found.reason).includes(text) && found;
        }),
      async approveRound() {
        world.approve(await world.waiting(PULL, "approval"));
      },
    });
    let isOpen = false;
    await run(rounds, (walk, options) =>
      program.serve(
        async (listeners) => {
          world.hubIsAt(listeners);
          clock.set(0);
          if (!isOpen) {
            await world.enroll();
            world.startUnit();
            await world.event("following");
            world.openIssue(ISSUE);
            plan(
              suite,
              {
                patch: forge.patchOf("The sample, and more.\n", baseBranch),
                "pr-draft": JSON.stringify({
                  title: "The sample, and more.",
                  body: "Why.",
                  draft: true,
                }),
              },
              { proposedBranch: "main" },
              false,
            );
            await world.dispatch(ISSUE);
            if (publisher.approval !== false)
              world.approve(await world.waiting(ISSUE, "approval"));
            await world.event("released", ISSUE);
            apis.showPull(review.read);
            isOpen = true;
          }
          await walk(listeners);
        },
        {
          ...world.apis.start,
          ...options,
          overrides: { sources, ...options?.overrides },
        },
      ),
    );
  });
}

type Tail<Args extends readonly unknown[]> = Args extends readonly [
  unknown,
  ...infer Rest,
]
  ? Rest
  : never;

/** The same for the suite of one test file, which starts after the file is
 * read. */
export const roundsOf = (getSuite: () => Suite) => ({
  /** How many agents were started for the plan of now. */
  started: () =>
    agentLog(getSuite()).filter(({ event }) => event === "started").length,
  plan: (...args: Tail<Parameters<typeof plan>>) => plan(getSuite(), ...args),
  planAnswer: (...args: Tail<Parameters<typeof planAnswer>>) =>
    planAnswer(getSuite(), ...args),
  planRepair: (...args: Tail<Parameters<typeof planRepair>>) =>
    planRepair(getSuite(), ...args),
  planResolution: (...args: Tail<Parameters<typeof planResolution>>) =>
    planResolution(getSuite(), ...args),
  withPull: (...args: Tail<Parameters<typeof withPull>>) =>
    withPull(getSuite(), ...args),
});

/** An open thread with these replies. */
export const replyOf = (threadId: string, ...replies: string[]) => ({
  id: threadId,
  isResolved: false,
  replies,
});

/** The parents of the newest commit of the pull request. */
export const parents = ({ forge }: FirstRun) =>
  forge.show("--no-patch", "--format=%P", BRANCH).split(" ");
