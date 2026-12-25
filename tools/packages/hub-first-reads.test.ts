// Scope: the order of full reads over the repositories that spend one owner's
// allowance: a first read goes before another pull request's second one.
import { strict as assert } from "node:assert";
import { afterEach, expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createFirstReads,
  createGithubReader,
  createInventoryScanner,
  createPullLister,
  createSourceRefresher,
} from "../../packages/hub/src/intake/index.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import {
  BASE,
  FOREIGN_REPO_ID,
  FORGE,
  openIntakeStorage,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import { deliver, list, pullData, success } from "./hub-read-fixture.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";

const AUTHORS = ["robot"];
const repository = (id: number, name: string, ownerId = OWNER_ID) => ({
  repositoryId: String(id),
  ownerId: String(ownerId),
  owner: "example-owner",
  name,
  partition: repoPartition(FORGE, String(id)),
});
const BUSY = repository(REPO_ID, "busy");
const QUIET = repository(FOREIGN_REPO_ID, "quiet");
const THIRD = repository(FOREIGN_REPO_ID + 1, "third");
type Repository = typeof BUSY;
const pull = ({ partition }: Repository, number: number) => ({
  partition,
  target: JSON.stringify(["pull", number]),
});
const headOf = (number: number) => number.toString(16).padStart(40, "a");
const HOUR_MS = 3_600_000;

const opened: Disposable[] = [];
afterEach(() => {
  for (const database of opened.splice(0)) database[Symbol.dispose]();
});

/** Two repositories on one Hub. `asked` names each pull request read, in
 * order. A read is refused while `refuse` gives a reason for it. */
function open({ ordered = true, repositories = [BUSY, QUIET] } = {}) {
  const database = openIntakeStorage();
  opened.push(database);
  const { storage, db } = database;
  for (const { partition } of repositories)
    db.run(
      "INSERT OR IGNORE INTO partition_head VALUES (?,'repo',0,NULL,NULL)",
      [partition],
    );
  const governed = createHarness({ capacity: 1_000 });
  const nowMs = governed.clock.wallMs;
  const asked: string[] = [];
  let looks = 0;
  let gate: Promise<void> | undefined;
  const served = new Set(repositories.map(({ partition }) => partition));
  let refuse: (
    name: string,
    priority: boolean,
  ) => ReturnType<typeof unread> | undefined = () => undefined;
  const whole = createGithubReader({
    forgeId: FORGE,
    repositories,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key: TRACKER,
    requestId: () => uniqueRequestId("first-reads"),
    tracksReadiness: () => true,
    comparisonFiles: true,
    async transport({ operation, query, variables }) {
      if (operation === "JigCompareFiles")
        return success({
          base_commit: { sha: BASE },
          merge_base_commit: { sha: BASE },
          files: [],
        });
      const known = repositories.find(({ name }) => name === variables.name);
      assert(known);
      const facts = (number: number) =>
        pullData({
          number,
          isDraft: true,
          author: { __typename: "User", databaseId: 9, login: "robot" },
          url: `https://forge.example/example-owner/${known.name}/pull/${number}`,
          headRefOid: headOf(number),
          headRef: { target: { oid: headOf(number), statusCheckRollup: null } },
          baseRef: { target: { oid: BASE, file: null } },
          reviewThreads: { ...list([]), totalCount: 0 },
        });
      const aliases = [
        ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
      ];
      return success({
        repository: {
          databaseId: Number(known.repositoryId),
          owner: { databaseId: Number(known.ownerId) },
          nameWithOwner: `example-owner/${known.name}`,
          file: null,
          ...(operation === "JigPulls" || operation === "JigOpenPulls"
            ? { pullRequests: list([1, 2, 3].map((number) => ({ number }))) }
            : {}),
          ...(aliases.length
            ? Object.fromEntries(
                aliases.map(([, alias, number]) => [
                  String(alias),
                  facts(Number(number)),
                ]),
              )
            : { pullRequest: facts(Number(variables.number)) }),
        },
      });
    },
  });
  const nameOf = (partition: string) =>
    repositories.find((known) => known.partition === partition)?.name;
  const numberOf = (target: string) =>
    (JSON.parse(target) as [string, number])[1];
  const reader: typeof whole = {
    ...whole,
    async read(target, signal, priority) {
      const name = `${nameOf(target.partition)}#${numberOf(target.target)}`;
      const refusal = refuse(name, priority !== undefined);
      asked.push(refusal ? `${name} refused` : name);
      if (name.startsWith("quiet")) await gate;
      return refusal ?? (await whole.read(target, signal, priority));
    },
    async readPulls(repositoryId, targets, signal) {
      const names = targets.map(
        ({ partition, target }) => `${nameOf(partition)}#${numberOf(target)}`,
      );
      const refusals = names.map((name) => refuse(name, false));
      asked.push(
        ...names.map((name, at) => (refusals[at] ? `${name} refused` : name)),
      );
      const answers = await whole.readPulls(repositoryId, targets, signal);
      return answers.map((answer, at) => refusals[at] ?? answer);
    },
  };
  const notice = {
    storage,
    nowMs,
    onDefect: ({ cause }: { cause: string }) => {
      if (cause !== "deadline-passed") throw new Error(cause);
    },
  };
  const refresher = createSourceRefresher({ ...notice, readers: [reader] });
  const slugOf = ({ owner, name }: Repository) => `${owner}/${name}`;
  const waiting = (known: Repository) =>
    storage.firstPullReads(known.partition, slugOf(known), nowMs(), AUTHORS);
  const readFirst = ordered
    ? createFirstReads({
        ...notice,
        repositories,
        reader,
        refresher,
        serves: (partition) => served.has(partition),
        waiting(known) {
          looks += 1;
          return waiting(known);
        },
      })
    : undefined;
  const lister = createPullLister({
    ...notice,
    reader,
    refresher,
    readFirst,
    targets(id) {
      const known = repositories.find(
        ({ repositoryId }) => repositoryId === id,
      );
      assert(known);
      return storage.capturePullsToRead(
        known.partition,
        slugOf(known),
        nowMs(),
        AUTHORS,
      );
    },
  });
  const scanner = createInventoryScanner({
    ...notice,
    readers: [reader],
    refresher,
    readFirst,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
  });
  const signal = new AbortController().signal;
  return {
    storage,
    db,
    asked,
    served,
    waiting,
    scanner,
    clock: governed.clock,
    nowMs,
    refuseWith: (rule: typeof refuse) => {
      refuse = rule;
    },
    looks: () => looks,
    /** Keep the reads of the quiet repository waiting for `until`. */
    holdQuiet: (until: Promise<void>) => {
      gate = until;
    },
    /** A pull request that the Hub knows of but never read in full. */
    known(at: Repository, number: number, sinceMs = nowMs()) {
      const { partition, target } = pull(at, number);
      db.run(
        `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
        family_revision,evidence_rev,presence,author)
        VALUES (?,?,'pull','open',?,?,'{}',1,'{}','robot')`,
        [partition, target, at.repositoryId, number],
      );
      const noted = storage.recordReadinessAttempt({
        ...storage.captureSourceTarget({ partition, target }),
        atMs: sinceMs,
        sent: false,
        holdUntilAtMs: null,
      });
      expect(noted).toMatchObject({ ok: true });
    },
    /** Read it in full, and let its next poll become due. */
    async read(at: Repository, ...numbers: number[]) {
      await refresher.refreshBatch(
        numbers.map((number) => pull(at, number)),
        (idle) => whole.readPulls(at.repositoryId, idle, signal),
      );
    },
    pending: (at: Repository, limit = 100) =>
      refresher.refreshPending(at.partition, { limit, signal, readFirst }),
    poll: (at: Repository) => lister.list(at.repositoryId, signal),
  };
}

type World = ReturnType<typeof open>;

/** The busy repository has three pull requests read before, all due again by a
 * delivery. The quiet one has one that no read ever reached. */
async function busyAndQuiet(world: World) {
  for (const number of [1, 2, 3]) world.known(BUSY, number);
  await world.read(BUSY, 1, 2, 3);
  await world.clock.advance(6 * 60_000);
  world.known(QUIET, 7);
  for (const number of [1, 2, 3]) deliver(world.storage, pull(BUSY, number));
  deliver(world.storage, pull(QUIET, 7));
}

/** One balance pays for every read, and it is down to `left` of them. */
function balance(world: World, left: number, priority?: boolean) {
  const resetAtMs = world.nowMs() + HOUR_MS / 2;
  let rest = left;
  world.refuseWith((_name, isPriority) => {
    if (priority !== undefined && priority !== isPriority) return undefined;
    rest -= 1;
    return rest < 0 && world.nowMs() < resetAtMs
      ? unread("quota-wait", resetAtMs)
      : undefined;
  });
}

test("the last of the reserve goes to a first read in another repository", async () => {
  const world = open();
  await busyAndQuiet(world);
  balance(world, 1, true);
  await world.pending(BUSY);
  expect(world.asked[0]).toBe("quiet#7");
  expect(world.waiting(QUIET)).toEqual([]);
});

test("without the order the busy repository spends it on second reads", async () => {
  const world = open({ ordered: false });
  await busyAndQuiet(world);
  balance(world, 1, true);
  await world.pending(BUSY);
  await world.pending(QUIET);
  expect(world.asked.filter((name) => !name.includes("refused"))).toEqual([
    "busy#1",
  ]);
});

test("the poll of a busy repository reads the first reads of the others before its own second ones", async () => {
  const world = open();
  await busyAndQuiet(world);
  balance(world, 1, false);
  expect(await world.poll(BUSY)).toMatchObject({ read: 0, short: true });
  expect(world.asked[0]).toBe("quiet#7");
  expect(world.waiting(QUIET)).toEqual([]);
});

test("the hourly scan reads them first too, and none twice", async () => {
  const world = open();
  await busyAndQuiet(world);
  world.known(BUSY, 4);
  expect(
    await world.scanner.scan({
      partition: BUSY.partition,
      scope: { kind: "pulls" },
      readOpen: true,
    }),
  ).toMatchObject({ kind: "completed" });
  expect(world.asked.slice(0, 2).sort()).toEqual(["busy#4", "quiet#7"]);
  expect(world.asked.slice(2)).toEqual(["busy#1", "busy#2", "busy#3"]);
});

test("the longest wait goes first, whichever repository it is in", async () => {
  const world = open();
  const start = world.nowMs();
  await world.clock.advance(HOUR_MS);
  for (const [at, number, wait] of [
    [BUSY, 1, 30_000],
    [QUIET, 9, 10_000],
    [BUSY, 2, 20_000],
  ] as const) {
    world.known(at, number, start + wait);
    deliver(world.storage, pull(at, number));
  }
  await world.pending(BUSY);
  expect(world.asked).toEqual(["quiet#9", "busy#2", "busy#1"]);
});

test("only a delivery's pull request takes the reserve", async () => {
  const world = open();
  await busyAndQuiet(world);
  world.known(QUIET, 8, world.nowMs() - HOUR_MS);
  await world.pending(BUSY);
  expect(world.asked).toEqual(["quiet#7", "busy#1", "busy#2", "busy#3"]);
  // The other one waits for a read that its background share pays for.
  await world.clock.advance(6 * 60_000);
  await world.poll(BUSY);
  expect(world.asked[4]).toBe("quiet#8");
});

test("a spent reserve holds no first read back from its own background share", async () => {
  const world = open();
  await busyAndQuiet(world);
  balance(world, 0, true);
  await world.pending(BUSY);
  expect(world.asked[0]).toBe("quiet#7 refused");
  expect(await world.poll(QUIET)).toMatchObject({ read: 1 });
  expect(world.waiting(QUIET)).toEqual([]);
});

test("a repository with a spent share of its own holds up no other", async () => {
  const world = open();
  await busyAndQuiet(world);
  world.known(BUSY, 4);
  world.refuseWith((name) =>
    name.startsWith("quiet")
      ? unread("budget-exhausted", world.nowMs() + HOUR_MS / 2)
      : undefined,
  );
  expect(await world.poll(BUSY)).toMatchObject({ read: 4 });
  expect(world.asked.slice(0, 2).sort()).toEqual(["busy#4", "quiet#7 refused"]);
  await world.clock.advance(6 * 60_000);
  world.asked.length = 0;
  await world.poll(BUSY);
  // Nothing is asked of a share that is known to be spent.
  expect(world.asked).toEqual(["busy#1", "busy#2", "busy#3", "busy#4"]);
});

test("a pull request that cannot be read lets the others go on", async () => {
  const world = open();
  await busyAndQuiet(world);
  world.refuseWith((name) =>
    name === "quiet#7" ? unread("deadline-passed") : undefined,
  );
  await world.pending(BUSY);
  expect(world.asked).toEqual([
    "quiet#7 refused",
    "busy#1",
    "busy#2",
    "busy#3",
  ]);
  world.asked.length = 0;
  for (const number of [1, 2, 3]) deliver(world.storage, pull(BUSY, number));
  await world.clock.advance(60_000);
  await world.pending(BUSY);
  expect(world.asked).toEqual(["busy#1", "busy#2", "busy#3"]);
});

test("the next turn begins with another one than the last that failed", async () => {
  const world = open();
  await busyAndQuiet(world);
  world.known(QUIET, 8);
  deliver(world.storage, pull(QUIET, 8));
  world.refuseWith((name) =>
    name === "quiet#7" ? unread("deadline-passed") : undefined,
  );
  await world.pending(BUSY);
  expect(world.asked).toContain("quiet#7 refused");
  expect(world.asked).not.toContain("quiet#8");
  world.asked.length = 0;
  await world.clock.advance(90_000);
  deliver(world.storage, pull(BUSY, 1));
  await world.pending(BUSY);
  expect(world.asked).toEqual(["quiet#8", "busy#1"]);
});

test("a spent share leaves the turn to the next repository", async () => {
  const world = open({ repositories: [BUSY, QUIET, THIRD] });
  await busyAndQuiet(world);
  await world.clock.advance(1_000);
  world.known(THIRD, 9);
  world.refuseWith((name) =>
    name.startsWith("quiet")
      ? unread("budget-exhausted", world.nowMs() + HOUR_MS / 2)
      : undefined,
  );
  await world.poll(BUSY);
  expect(world.asked.slice(0, 2)).toEqual(["quiet#7 refused", "third#9"]);
});

test("loops that come together wait for the same first read", async () => {
  const world = open();
  await busyAndQuiet(world);
  const answer = Promise.withResolvers<void>();
  world.holdQuiet(answer.promise);
  const passes = [world.pending(BUSY), world.pending(BUSY)];
  while (world.asked.length === 0) await Bun.sleep(0);
  for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(0);
  expect(world.asked).toEqual(["quiet#7"]);
  answer.resolve();
  await Promise.all(passes);
  expect(world.asked.filter((name) => name === "quiet#7")).toHaveLength(1);
  expect(world.asked).toContain("busy#3");
  // One look at the two repositories serves both passes.
  expect(world.looks()).toBe(2);
});

test("a repository that is not bound here, or has another owner, is not read", async () => {
  const unbound = open();
  await busyAndQuiet(unbound);
  unbound.served.delete(QUIET.partition);
  await unbound.pending(BUSY);
  expect(unbound.asked).toEqual(["busy#1", "busy#2", "busy#3"]);

  const other = open({
    repositories: [BUSY, { ...QUIET, ownerId: String(OWNER_ID + 1) }],
  });
  await busyAndQuiet(other);
  await other.pending(BUSY);
  expect(other.asked).toEqual(["busy#1", "busy#2", "busy#3"]);
});
