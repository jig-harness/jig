// Scope: a Linear team whose issues go to repositories by label: which one an
// issue is offered in, what Work shows of one that is offered nowhere, labels
// that change before an offer, before a claim and after it, and the dispatch
// command. The Hub, its store, both readers and the bindings are real.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  OTHER_REPO,
  OTHER_REPO_ID,
  PICKUP_LABEL,
  REPO,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";
import { claim, type Served } from "./hub-offers-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { until } from "./hub-sources-fixture.ts";

const FIRST = "repo:sample";
const SECOND = "repo:other";
const byLabel = { [FIRST]: REPO_ID, [SECOND]: OTHER_REPO_ID };
const BOTH = [REPO_ID, OTHER_REPO_ID];
/** More labels than one read of an issue shows. */
const MANY = Array.from({ length: 65 }, (_, at) => `label-${at}`);

type Labelled = NonNullable<
  NonNullable<Parameters<typeof openLinearHub>[0]>["labelled"]
>;

const workId = (id: string) => `issue:${WORKSPACE}:${TEAM}:${id}`;

/** The Hub with the issues of `labels`, each read once, and its own pickup. */
async function openRouting(
  labelled: Labelled,
  labels: Readonly<Record<string, readonly string[]>>,
) {
  const env = await openLinearHub({
    linearPickupLabel: PICKUP_LABEL,
    pageSize: 50,
    labelled,
  });
  const { hub, intake, clock, linearServer } = env;
  const source = intake.issues;
  if (!source?.linear) throw new HubFixtureError("expected a Linear source");
  let revision = 0;
  /** Linear shows these labels from now on. */
  function label(id: string, names: readonly string[]) {
    revision += 1;
    linearServer.issues.set(
      id,
      makeIssue(id, {
        labels: [PICKUP_LABEL, ...names],
        updatedAt: `2026-12-16T10:00:0${revision}.000Z`,
      }),
    );
  }
  const read = async (id: string) =>
    expect(
      await source.refresher.refresh({
        partition: LINEAR_PARTITION,
        target: issueTarget(TEAM, id),
      }),
    ).toEqual({ kind: "refreshed" });
  for (const [id, names] of Object.entries(labels)) {
    label(id, names);
    await read(id);
  }
  const wall = { wallMs: clock.wallMs };
  const pickups = createPickups({
    storage: hub.hub,
    clock: {
      ...wall,
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    random: randomBytes,
    source,
    inTurn: (run) => run(),
  });
  return {
    ...env,
    source,
    label,
    read,
    evaluate: () => pickups.evaluate(new AbortController().signal),
    dispatch: createDispatch({
      storage: hub.hub,
      clock: wall,
      random: randomBytes,
      inTurn: (run) => run(),
      source: {
        ...source,
        linear: { ...source.linear, startOf: async () => "ready" as const },
      },
    }),
    /** The issues that Work shows to a viewer of these repositories. */
    shown: (repositoryIds: readonly string[]) =>
      hub.hub
        .openWorkItems(repositoryIds, 50)
        .items.map((item) => item.workId ?? "")
        .sort(),
    refusalOf: (id: string) =>
      hub.hub
        .openWorkItems(BOTH, 50)
        .items.find((item) => item.workId === workId(id))?.order?.baseRefusal,
    [Symbol.asyncDispose]: env[Symbol.asyncDispose],
  };
}

const offered = ({ events }: Served) =>
  Object.fromEntries(
    events.flatMap(({ kind, payload }) =>
      kind === "work.offered" ? [[payload.workId, payload.repo]] : [],
    ),
  );

async function refusedWith(answer: Promise<unknown>): Promise<string> {
  try {
    await answer;
  } catch (error) {
    if (error instanceof RequestRefusal)
      return `${error.failure.code}: ${error.failure.reason}`;
    throw error;
  }
  throw new Error("the command was not refused");
}

test("an issue is offered in the repository that its label names, and one that no label places is shown with the reason", async () => {
  await using env = await openRouting(
    { mapping: { byLabel }, confirmed: BOTH },
    {
      "iss-1": [FIRST],
      "iss-2": [SECOND, "bug"],
      "iss-3": ["bug"],
      "iss-4": [FIRST, SECOND],
      "iss-5": [SECOND, ...MANY],
    },
  );
  await env.evaluate();
  expect(offered(await env.feed.poll(null))).toEqual({
    [workId("iss-1")]: REPO,
    [workId("iss-2")]: OTHER_REPO,
  });
  expect(env.refusalOf("iss-3")).toStartWith(
    "Not offered (repository-unlabelled)",
  );
  expect(env.refusalOf("iss-4")).toStartWith(
    "Not offered (several-repositories)",
  );
  // Its pickup label may be among those not shown, so it does not wait either.
  expect(env.refusalOf("iss-5")).toBeUndefined();
  expect(await refusedWith(env.dispatch({ key: "ENG-5" }))).toStartWith(
    "effect-forbidden: Not offered (labels-unread)",
  );
  expect(env.shown([OTHER_REPO_ID])).toEqual([workId("iss-2")]);
  expect(env.shown([REPO_ID])).toEqual(
    ["iss-1", "iss-3", "iss-4", "iss-5"].map(workId),
  );
  expect(env.defects).toEqual([]);
});

test("a label for a repository that nobody confirmed for the team offers nothing and shows its viewers nothing", async () => {
  await using env = await openRouting(
    { mapping: { default: REPO_ID, byLabel }, confirmed: [REPO_ID] },
    { "iss-1": [], "iss-2": [SECOND] },
  );
  await env.evaluate();
  expect(offered(await env.feed.poll(null))).toEqual({
    [workId("iss-1")]: REPO,
  });
  expect(env.refusalOf("iss-2")).toStartWith(
    "Not offered (repository-unconfirmed)",
  );
  expect(env.shown([OTHER_REPO_ID])).toEqual([]);
  expect(env.shown([REPO_ID])).toEqual([workId("iss-1"), workId("iss-2")]);
  expect(await refusedWith(env.dispatch({ key: "ENG-2" }))).toStartWith(
    "effect-forbidden: Not offered (repository-unconfirmed)",
  );
});

test("a label that changes before the offer or before the claim changes the repository, and a claimed issue keeps its own", async () => {
  await using env = await openRouting(
    { mapping: { default: REPO_ID, byLabel }, confirmed: BOTH },
    { "iss-1": [FIRST] },
  );
  // Before the offer.
  env.label("iss-1", [SECOND]);
  await env.read("iss-1");
  await env.evaluate();
  const first = await env.feed.poll(null);
  expect(offered(first)).toEqual({ [workId("iss-1")]: OTHER_REPO });

  // Before the claim: the offer for the other repository cannot be taken.
  env.label("iss-1", []);
  await env.read("iss-1");
  expect(await claim(env, first)).toMatchObject({ ok: false });
  await env.evaluate();
  const second = await env.feed.poll(null);
  expect(offered(second)).toEqual({ [workId("iss-1")]: REPO });
  expect(await claim(env, second)).toMatchObject({ ok: true });

  // After it: nothing is offered in the repository of the new label.
  env.label("iss-1", [SECOND]);
  await env.read("iss-1");
  await env.evaluate();
  expect(
    offered(await env.feed.poll(second.cursor))[workId("iss-1")],
  ).toBeUndefined();
  expect(await refusedWith(env.dispatch({ key: "ENG-1" }))).toStartWith(
    "exclusivity-held: ",
  );
  // Its start counts for the repository it was started in.
  expect(env.hub.hub.issueStarts(0)).toMatchObject([
    { workId: workId("iss-1"), pending: false, repositoryId: REPO_ID },
  ]);
});

test("the poll of a team notices that an issue's label names another repository now", async () => {
  await using env = await openRouting(
    { mapping: { byLabel }, confirmed: BOTH },
    { "iss-1": [FIRST] },
  );
  expect(env.shown([REPO_ID])).toEqual([workId("iss-1")]);
  env.label("iss-1", [SECOND]);
  await using _running = env.intake.start();
  await until("the relabelled issue", () =>
    env.shown([OTHER_REPO_ID]).includes(workId("iss-1")),
  );
  // The intake reads GitHub as well, whose own items belong here.
  expect(env.shown([REPO_ID])).not.toContain(workId("iss-1"));
});

test("the dispatch command follows the label and refuses with the same reasons", async () => {
  await using env = await openRouting(
    { mapping: { byLabel }, confirmed: BOTH },
    { "iss-1": [SECOND], "iss-2": [], "iss-3": [FIRST, SECOND] },
  );
  expect(await refusedWith(env.dispatch({ key: "ENG-2" }))).toStartWith(
    "effect-forbidden: Not offered (repository-unlabelled)",
  );
  expect(await refusedWith(env.dispatch({ key: "ENG-3" }))).toStartWith(
    "effect-forbidden: Not offered (several-repositories)",
  );
  expect(await env.dispatch({ key: "ENG-1" })).toMatchObject({
    workId: workId("iss-1"),
  });
  expect(offered(await env.feed.poll(null))).toEqual({
    [workId("iss-1")]: OTHER_REPO,
  });
});
