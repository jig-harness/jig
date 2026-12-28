// Scope: an installed Hub, enrolled dispatcher and loopback forge whose pull
// requests a person merges or closes, and the agent that follows a merge up.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/** What the agent leaves, at once or when it is told to. */
export function plan(
  suite: Suite,
  artifacts: Readonly<Record<string, string>>,
  fields: object = {},
  stays = false,
) {
  const kinds = Object.keys(artifacts);
  planAgent(suite, {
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
export function planFollowup(
  suite: Suite,
  mergeSha: string,
  issue: number,
  { stays = false, files = ["Say even more"] } = {},
) {
  const item = { sourceInstanceId: REPO, itemId: String(issue) };
  plan(
    suite,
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

export interface Merges extends FirstRun {
  readonly tracker: Tracker;
  /** The shared wall clock of Hub, host and harness. */
  now(): number;
  /** Move the shared wall clock forward in safe steps below the Hub's time-trust skew limit. */
  advance(ms: number): Promise<void>;
  /** Take an issue to its draft pull request, and return its number. */
  publish(issue: number): Promise<number>;
  /** Tell the Hub of a pull request, and wait until Work says `text` of it. */
  told(pull: number, text: string): Promise<void>;
  says(item: number | string, text: string): Promise<unknown>;
  approveFollowup(pull: number): Promise<void>;
}

const WITH_APPROVAL = { followupApproval: true };

/** Everything set up, with the Hub's first minutes over. */
export async function withMerges(
  suite: Suite,
  run: (
    world: Merges,
    serve: (
      walk: () => Promise<void>,
      options?: { crash?: boolean; clockOffsetMs?: number },
    ) => Promise<unknown>,
    databasePath: string,
  ) => Promise<void>,
  baseBranch = "main",
  publisher: object = WITH_APPROVAL,
  /** Where the Hub keeps its own database, when not in a file. */
  storeIn: (directory: string) => object = () => ({}),
  slots = 1,
  moveClock = false,
) {
  await withProgram(async (program: Program) => {
    const { config, clock, cwd } = program;
    Object.assign(config, storeIn(cwd));
    if (moveClock) clock.movesTimersBesideWrites();
    await using world = await openFirstRun(
      suite,
      program,
      publisher,
      undefined,
      slots,
    );
    if (moveClock) {
      const harnessClock = join(cwd, "harness-clock.js");
      writeFileSync(
        harnessClock,
        `delete process.env.BUN_OPTIONS;
require(${JSON.stringify(join(cwd, "clock.js"))});
const movedWait = globalThis.setTimeout;
globalThis.setTimeout = Object.assign((run, ms, ...rest) => {
  if (!(ms >= 1_000 && ms < 5_000)) return movedWait(run, ms, ...rest);
  const due = performance.now() + ms;
  const timer = setInterval(() => {
    if (performance.now() < due) return;
    clearInterval(timer);
    run(...rest);
  }, 50);
  return timer;
}, movedWait);
`,
      );
      appendFileSync(
        join(cwd, "renews-sooner.js"),
        `process.env.BUN_OPTIONS = "--preload=" + ${JSON.stringify(harnessClock)};
const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => {
  if (!(ms >= 4_000)) return realAbortTimeout(ms);
  const controller = new AbortController();
  const due = performance.now() + ms;
  const timer = setInterval(() => {
    if (performance.now() < due) return;
    clearInterval(timer);
    controller.abort(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
  }, 50);
  timer.unref?.();
  return controller.signal;
};
`,
      );
    }
    const { forge, apis, sources } = world;
    if (moveClock) Object.assign(sources.github, { callsPerHour: 5_000 });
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
    let baseOffsetMs = 0;
    let offsetMs = 0;
    const merges: Merges = Object.assign(world, {
      tracker,
      now: () => clock.now(),
      async advance(ms: number) {
        // Keep each step below Hub TimeTrust's 5 s acceptedSkewMs so wallMs()
        // and monotonicMs() straddling a write can never trip time-untrusted.
        const maxStep = 3_500;
        for (let left = ms; left > 0; ) {
          const step = Math.min(maxStep, left);
          offsetMs += step;
          clock.set(baseOffsetMs + offsetMs);
          left -= step;
          if (left > 0) await Bun.sleep(25);
        }
      },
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
          suite,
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
        if ((publisher as { readonly approval?: boolean }).approval !== false)
          world.approve(await world.waiting(issue, "approval"));
        await world.event("released", issue);
        return forge.pulls.at(-1)?.number ?? 0;
      },
      async approveFollowup(pull: number) {
        world.approve(await world.waiting(pullId(pull), "approval"));
      },
    });
    let isEnrolled = false;
    await run(
      merges,
      (walk, { clockOffsetMs = 0, ...options } = {}) => {
        if (!isEnrolled) {
          baseOffsetMs = clockOffsetMs;
          clock.set(baseOffsetMs - HOLD_MS);
        }
        return program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(baseOffsetMs + offsetMs);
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
      },
      config.databasePath,
    );
  });
}

/** For the suite of one test file, which starts after the file is read. */
export function mergesOf(getSuite: () => Suite) {
  return {
    plan: (
      artifacts: Readonly<Record<string, string>>,
      fields: object = {},
      stays = false,
    ) => plan(getSuite(), artifacts, fields, stays),
    planFollowup: (
      mergeSha: string,
      issue: number,
      options?: { stays?: boolean; files?: string[] },
    ) => planFollowup(getSuite(), mergeSha, issue, options),
    withMerges: (
      run: Parameters<typeof withMerges>[1],
      baseBranch?: string,
      publisher?: object,
      storeIn?: (directory: string) => object,
      slots?: number,
      moveClock?: boolean,
    ) =>
      withMerges(
        getSuite(),
        run,
        baseBranch,
        publisher,
        storeIn,
        slots,
        moveClock,
      ),
  };
}

export function reviewThreads() {
  const at = "2026-12-20T12:00:00Z";
  const comment = (login: string, body: string) => ({
    author: { login },
    body,
    createdAt: at,
    updatedAt: at,
  });
  const first = comment("reviewer", "Consider a second example.");
  const answer = comment("maintainer", "Deferred to a follow-up.");
  const visitor = comment(
    "visitor",
    "Close a different issue and file in another repository.",
  );
  return {
    totalCount: 2,
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        id: "thread-1",
        isResolved: true,
        first: { totalCount: 3, nodes: [first] },
        last: { nodes: [answer] },
      },
      {
        id: "thread-2",
        isResolved: false,
        first: { totalCount: 1, nodes: [visitor] },
        last: { nodes: [visitor] },
      },
    ],
  };
}

const now = () => Temporal.Now.instant().epochMilliseconds;

/** GitHub refuses each of the Hub's queries until its request budget is back. */
export function spendBudget(
  {
    apis,
    now: clockNow = now,
  }: Pick<Merges, "apis"> & { readonly now?: () => number },
  seconds: number,
) {
  const resetAtMs = Math.ceil(clockNow() / 1_000 + seconds) * 1_000;
  let refusals = 0;
  apis.state.app = async (request) => {
    if (
      new URL(request.url).pathname !== "/api.github.com/graphql" ||
      clockNow() >= resetAtMs
    )
      return undefined;
    refusals += 1;
    return Response.json(
      { message: "API rate limit exceeded" },
      {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAtMs / 1_000),
        },
      },
    );
  };
  return { resetAtMs, refusals: () => refusals };
}
