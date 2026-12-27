// Scope: the running intake of a Hub with two repositories of one owner reads
// a pull request it never read before it reads another one again.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import { BASE, openIntakeStorage } from "./hub-intake-fixture.ts";
import { deliver, list, pullData } from "./hub-read-fixture.ts";
import { SECRETS } from "./hub-sources-fixture.ts";

const INSTANCE = "test-hub";
const OWNER = { owner: "example-owner", ownerId: "2001" };
const BUSY = { ...OWNER, name: "busy", repositoryId: "3001" };
const QUIET = { ...OWNER, name: "quiet", repositoryId: "3002" };
const REPOSITORIES = [BUSY, QUIET].map((repository) => ({
  ...repository,
  takeOverAuthors: ["robot"],
}));
const partitionOf = ({ repositoryId }: typeof BUSY) =>
  repoPartition("github.com", repositoryId);
const headOf = (number: number) => number.toString(16).padStart(40, "a");

const factsOf = (name: string, number: number) => ({
  ...pullData({
    number,
    isDraft: false,
    author: { __typename: "User", databaseId: 9, login: "robot" },
    url: `https://github.com/${OWNER.owner}/${name}/pull/${number}`,
    // A conflict keeps the poll at its short interval.
    mergeable: "CONFLICTING",
    reviewDecision: null,
    headRefOid: headOf(number),
    headRef: { target: { oid: headOf(number), statusCheckRollup: null } },
    baseRef: { target: { oid: BASE, file: null } },
    reviewThreads: { ...list([]), totalCount: 0 },
    witnessComments: list([]),
  }),
});

async function open() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-first-reads-"));
  const tokenFile = join(cwd, "token");
  const secretFile = join(cwd, "secret");
  for (const file of [tokenFile, secretFile])
    writeFileSync(file, "example-forge-credential\n", { mode: 0o600 });
  const opened = openIntakeStorage();
  const clock = createScriptedClock({
    wallMs: Temporal.Now.instant().epochMilliseconds,
  });
  let inFlight = 0;
  /** The full reads, as `name#number`, in the order they were answered. */
  const read: string[] = [];
  const defects: string[] = [];

  function answer(query: string, variables: Record<string, unknown>) {
    const operation = /^query (\w+)/.exec(query)?.[1] ?? "";
    const known = REPOSITORIES.find(({ name }) => name === variables.name);
    if (!known) return { data: null };
    const { name } = known;
    const full = (number: number) => {
      read.push(`${name}#${number}`);
      return factsOf(name, number);
    };
    const aliases = [
      ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
    ].map(([, alias, number]) => [String(alias), full(Number(number))]);
    return {
      data: {
        repository: {
          databaseId: Number(known.repositoryId),
          nameWithOwner: `${OWNER.owner}/${name}`,
          owner: { databaseId: Number(OWNER.ownerId) },
          file: null,
          issues: list([]),
          pullRequests: list([]),
          ...Object.fromEntries(aliases),
          ...(operation === "JigPullReadiness"
            ? { pullRequest: full(Number(variables.number)) }
            : {}),
          // The comparison is looked at once more after its files were read.
          ...(operation === "JigPullComparison"
            ? { pullRequest: factsOf(name, Number(variables.number)) }
            : {}),
        },
      },
    };
  }

  const storage = {
    ...opened.storage,
    fence: { instanceId: INSTANCE, coordinatorFenceToken: 1, recoveryEpoch: 1 },
    serving: () => true,
    storedSource: () => ({
      confirmed: true,
      record: {
        mode: "managed",
        pinnedInstanceId: INSTANCE,
        authorityGeneration: 1,
      },
    }),
    async addPartition(partition: string) {
      opened.db
        .query(
          "INSERT OR IGNORE INTO partition_head VALUES (?, ?, 0, NULL, NULL)",
        )
        .run(partition, partition.split(":")[0] ?? "");
      return { ok: true, changed: true };
    },
  } as unknown as RecoveredHubStorage;
  const intake = connectSources({
    config: readSources({
      registries: [],
      github: {
        webhookSecretFiles: [secretFile],
        tokenFile,
        callsPerHour: 2_000,
        repositories: REPOSITORIES,
      },
    }),
    secrets: SECRETS,
    instanceId: INSTANCE,
    storage,
    clock,
    async fetch(url, init) {
      if (url.includes("/compare/"))
        return Response.json({
          base_commit: { sha: BASE },
          merge_base_commit: { sha: BASE },
          files: [],
        });
      if (!url.endsWith("/graphql")) return Response.json({});
      const { query, variables } = JSON.parse(String(init.body));
      inFlight += 1;
      // The quiet repository answers late, so a read that does not wait for
      // it is answered before it.
      if (variables.name === QUIET.name) await Bun.sleep(5);
      inFlight -= 1;
      return Response.json(answer(query, variables));
    },
    onDefect: ({ cause }) => defects.push(cause),
  });

  const known = (at: typeof BUSY, number: number) =>
    opened.db.run(
      `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
      family_revision,evidence_rev,presence,author)
      VALUES (?,?,'pull','open',?,?,'{}',1,'{}','robot')`,
      [
        partitionOf(at),
        JSON.stringify(["pull", number]),
        at.repositoryId,
        number,
      ],
    );
  /** One second of the loops, with every answer taken in before the next. */
  async function second() {
    await clock.advance(1_000);
    for (let quiet = 0; quiet < 10; quiet += 1) {
      await Bun.sleep(0);
      if (inFlight > 0) quiet = 0;
    }
  }
  return {
    read,
    defects,
    intake,
    known,
    deliver: (at: typeof BUSY, number: number) =>
      deliver(opened.storage, {
        partition: partitionOf(at),
        target: JSON.stringify(["pull", number]),
      }),
    async run(seconds: number) {
      for (let ran = 0; ran < seconds; ran += 1) await second();
    },
    /** Let the loops run until they read something. */
    async next(seconds: number) {
      const from = read.length;
      for (let ran = 0; ran < seconds && read.length === from; ran += 1)
        await second();
      return read.slice(from);
    },
    [Symbol.dispose]() {
      opened[Symbol.dispose]();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

/** The busy repository was read whole, and another pull request of the quiet
 * one becomes known. */
async function started(world: Awaited<ReturnType<typeof open>>) {
  await world.run(1);
  for (const number of [1, 2]) world.known(BUSY, number);
  await world.run(120);
  expect(world.read).toContain("busy#1");
  expect(world.read).toContain("busy#2");
  world.known(QUIET, 7);
}

test("the poll of a busy repository starts with another one's first read", async () => {
  using world = await open();
  await using _running = world.intake.start();
  await started(world);
  expect((await world.next(120))[0]).toBe("quiet#7");
  expect(world.defects).toEqual([]);
}, 30_000);

test("a delivery to the busy repository waits for another one's first read", async () => {
  using world = await open();
  await using _running = world.intake.start();
  await started(world);
  world.deliver(BUSY, 1);
  world.deliver(QUIET, 7);
  world.intake.wake();
  expect((await world.next(15))[0]).toBe("quiet#7");
  expect(world.defects).toEqual([]);
}, 30_000);
