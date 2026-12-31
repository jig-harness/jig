// Scope: one Hub that reads the repositories of two GitHub owners, each with
// its own credential: which file each request reads its token from, what a
// configuration without an owner's credential is refused with, and that one
// owner's spent quota holds none of the other's reads.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { GithubReader } from "../../packages/hub/src/intake/github-reader.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import { createSourceRefresher } from "../../packages/hub/src/intake/refresh.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import { byOwner } from "../../packages/hub/src/program/source-owners.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  FORGE,
  githubDelivery,
  openIntakeStorage,
  pullEvent,
} from "./hub-intake-fixture.ts";
import { deliver } from "./hub-read-fixture.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import { openSources, SECRETS, sourcesConfig } from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

const INSTANCE = "test-hub";
/** The token of the owner the registry fake binds. It reads the registry. */
const FIRST = "admin";
const SECOND = "second-owner-token";
const OTHER = {
  owner: "other-owner",
  ownerId: "9999",
  name: "sample",
  repositoryId: "1003",
};

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

type Sources = ReturnType<typeof sourcesConfig>;

/** Both owners' repositories, each owner with its own token file. */
function twoOwners(sources: Sources, cwd: string) {
  const { tokenFile: _, ...github } = sources.github;
  const { registryTokenFile: _shared, ...rest } = sources;
  const first = join(cwd, "first-owner-token");
  const second = join(cwd, "second-owner-token");
  writeFileSync(first, `${FIRST}\n`, { mode: 0o600 });
  writeFileSync(second, `${SECOND}\n`, { mode: 0o600 });
  return {
    files: { first, second },
    sources: {
      ...rest,
      registries: [],
      linear: undefined,
      github: {
        ...github,
        owners: [
          { ownerId: LOCATION.ownerId, tokenFile: first },
          { ownerId: OTHER.ownerId, tokenFile: second },
        ],
        repositories: [...github.repositories, OTHER],
      },
    },
  };
}

async function open() {
  const apis = await openSources(INSTANCE);
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-owners-"));
  directories.push(cwd);
  const { files, sources } = twoOwners(sourcesConfig(cwd, apis.registry), cwd);
  const opened = openIntakeStorage();
  const clock = createScriptedClock({
    wallMs: Temporal.Now.instant().epochMilliseconds,
  });
  const sent: { url: string; credential: string | null }[] = [];
  const storage = {
    ...opened.storage,
    fence: { instanceId: INSTANCE, coordinatorFenceToken: 1, recoveryEpoch: 1 },
    serving: () => true,
    noteRegistry: async () => ({ ok: true, changed: false }),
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
    config: readSources(sources),
    secrets: SECRETS,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: (url, init) => {
      const credential = new Headers(init.headers).get("authorization");
      sent.push({ url, credential });
      const { host, pathname, search } = new URL(url);
      return fetch(
        new URL(
          `/${host}${pathname}${search}`,
          apis.start.env.JIG_TEST_SOURCES_URL,
        ),
        init,
      );
    },
    onDefect: () => undefined,
  });
  const forge = intake.forge;
  if (!forge) throw new Error("no forge reader");
  // Every owner's pull request answers; the registry fake has no such route.
  apis.state.app = async (request) =>
    request.url.includes("/pulls/") ? Response.json({}) : undefined;
  return {
    ...apis,
    clock,
    db: opened.db,
    files,
    sent,
    intake,
    storage,
    /** Read one pull request of `owner/sample`. */
    read: (owner: string) =>
      forge.rest({
        path: `repos/${owner}/sample/pulls/1`,
        signal: AbortSignal.timeout(15_000),
        deadlineAt: clock.wallMs() + 15_000,
      }),
    async [Symbol.asyncDispose]() {
      await apis[Symbol.asyncDispose]();
      opened[Symbol.dispose]();
    },
  };
}

/** A signed delivery as the listener hands it on. */
const delivered = (event: Record<string, unknown>) => {
  const { body } = githubDelivery(event, { secret: SECRETS.github[0] });
  return {
    rawBody: new TextEncoder().encode(body),
    message: JSON.parse(body),
    signal: new AbortController().signal,
  } as never;
};

const credentialsTo = (
  sent: readonly { url: string; credential: string | null }[],
  owner: string,
) =>
  new Set(
    sent
      .filter(({ url }) => url.includes(`/repos/${owner}/`))
      .map(({ credential }) => credential),
  );

const repositoryOf = (owner: string, ownerId: string, id: string) => ({
  id: Number(id),
  name: "sample",
  full_name: `${owner}/sample`,
  owner: { id: Number(ownerId), login: owner },
});

const deliverySecond = () =>
  delivered(
    pullEvent({
      repository: repositoryOf(OTHER.owner, OTHER.ownerId, OTHER.repositoryId),
    }),
  );

describe("two owners in one Hub", () => {
  test("each owner's reads open only that owner's token file", async () => {
    await using hub = await open();
    // Without the second owner's file, the first owner reads on.
    rmSync(hub.files.second);
    await hub.read(LOCATION.owner);
    expect(credentialsTo(hub.sent, LOCATION.owner)).toEqual(
      new Set([`Bearer ${FIRST}`]),
    );
    expect(credentialsTo(hub.sent, OTHER.owner)).toEqual(new Set());

    // And without the first owner's file, the second owner does.
    writeFileSync(hub.files.second, `${SECOND}\n`, { mode: 0o600 });
    rmSync(hub.files.first);
    hub.sent.length = 0;
    await hub.read(OTHER.owner);
    // The registry of the second owner is read with its token too.
    await (async () => hub.intake.handlers.github?.(deliverySecond()))().catch(
      () => undefined,
    );
    expect(credentialsTo(hub.sent, OTHER.owner)).toEqual(
      new Set([`Bearer ${SECOND}`]),
    );
    expect(
      hub.sent.some(({ url }) =>
        url.includes(`/repos/${OTHER.owner}/.jig-hub-authority`),
      ),
    ).toBe(true);
    expect(
      hub.sent.every(({ credential }) => credential !== `Bearer ${FIRST}`),
    ).toBe(true);
  });

  test("a delivery or installation event of an unlisted account keeps nothing", async () => {
    await using hub = await open();
    const rows = () =>
      hub.db.query("SELECT count(*) AS n FROM event_record").get() as {
        n: number;
      };
    const before = rows();
    const github = hub.intake.handlers.github;
    const stranger = repositoryOf("stranger", "7777", "5555");
    // Its delivery is refused, so a replay anywhere writes nothing.
    await expect(
      (async () =>
        await github?.(delivered(pullEvent({ repository: stranger }))))(),
    ).rejects.toThrow("not authenticated");
    expect(
      await github?.(
        delivered({
          action: "created",
          installation: {
            id: 1,
            account: { id: 7777, login: "stranger" },
          },
          repositories: [{ id: 5555, name: "sample" }],
        }),
      ),
    ).toMatchObject({ message: { result: "ignored" } });
    expect(rows()).toEqual(before);
    expect(hub.sent).toEqual([]);
  });

  test("a repository of an owner the Hub does not read sends nothing", async () => {
    await using hub = await open();
    const answer = await hub.read("stranger");
    expect(answer).toMatchObject({ ok: false });
    expect(hub.sent).toEqual([]);
  });

  test("one owner's held reads hold none of the other owner's", async () => {
    await using hub = await open();
    hub.state.app = async (request) =>
      request.headers.get("authorization") === `Bearer ${SECOND}`
        ? new Response("unavailable", { status: 503 })
        : request.url.includes("/pulls/")
          ? Response.json({})
          : undefined;
    // An outage that outlasts its repeat holds the second owner's reads.
    const failing = hub.read(OTHER.owner);
    // Wait until the first 503 has been sent and entered the transport's retry
    // pause (a second sleep beside the call's deadline watcher), then advance
    // only that pause so the clock never races past the call's deadline.
    const waitUntil = performance.now() + 15_000;
    while (
      (hub.sent.length < 1 || hub.clock.pendingSleeps() < 2) &&
      performance.now() < waitUntil
    )
      await Bun.sleep(5);
    expect(hub.sent.length).toBe(1);
    expect(hub.clock.pendingSleeps()).toBeGreaterThanOrEqual(2);
    await hub.clock.advance(250);
    expect(await failing).toMatchObject({ ok: false });
    expect(hub.sent.length).toBe(2);
    const held = hub.sent.length;
    expect(await hub.read(OTHER.owner)).toMatchObject({ ok: false });
    expect(hub.sent.length).toBe(held);
    // The first owner's read still goes out and is answered.
    expect(await hub.read(LOCATION.owner)).toMatchObject({ ok: true });
    expect(hub.sent.slice(held).map(({ credential }) => credential)).toEqual([
      `Bearer ${FIRST}`,
    ]);
  });
});

test("a managed base is read only for a repository as it is configured", async () => {
  const first = {
    owner: "first-owner",
    ownerId: "1",
    name: "sample",
    repositoryId: "11",
  };
  const asked: string[] = [];
  const reader = (ownerId: string) =>
    ({
      base: async () => {
        asked.push(ownerId);
        return { ok: true };
      },
    }) as unknown as GithubReader;
  const readers = byOwner(
    new Map([
      [first.ownerId, reader(first.ownerId)],
      [OTHER.ownerId, reader(OTHER.ownerId)],
    ]),
    [first, OTHER],
  );
  expect(await readers.base(OTHER)).toMatchObject({ ok: true });
  expect(asked).toEqual([OTHER.ownerId]);
  // An unknown repository, and a known one under another owner.
  for (const repository of [
    { ...OTHER, repositoryId: "5555" },
    { ...OTHER, ownerId: first.ownerId },
    { ...OTHER, owner: first.owner },
  ])
    expect(await readers.base(repository)).toMatchObject({
      ok: false,
      failure: { code: "outside-scope" },
    });
  expect(asked).toEqual([OTHER.ownerId]);
});

test("the last known base is the one its owner's reader keeps", () => {
  const first = { ...OTHER, owner: "first-owner", ownerId: "1" };
  const reader = (baseSha: string) =>
    ({
      knownBase: () => ({ baseBranch: "main", baseSha }),
      knownSettings: () => ({ baseBranch: "main", baseSha }),
    }) as unknown as GithubReader;
  const readers = byOwner(
    new Map([
      [first.ownerId, reader("first")],
      [OTHER.ownerId, reader("other")],
    ]),
    [{ ...first, repositoryId: "11" }, OTHER],
  );
  expect(readers.knownBase?.(OTHER)).toMatchObject({ baseSha: "other" });
  expect(readers.knownSettings?.(OTHER)).toMatchObject({ baseSha: "other" });
});

test("one owner's spent quota ends no pass over the other's issues", async () => {
  using opened = openIntakeStorage();
  const partition = trackerPartition(FORGE);
  const asked: string[] = [];
  /** A reader that answers "no such issue", or that its quota is spent. */
  const reader = (ownerId: string, repoId: string, spent: boolean) =>
    ({
      subjectOf: (_: string, namespace: string | null) =>
        namespace === repoId
          ? { kind: "repository", forgeId: FORGE, ownerId, repoId }
          : undefined,
      read: async ({ target }: { target: string }) => {
        asked.push(target);
        return spent
          ? unread("quota-wait")
          : {
              ok: true,
              value: { kind: "absent", authorityGeneration: 1 },
            };
      },
    }) as unknown as GithubReader;
  const readers = byOwner(
    new Map([
      ["1", reader("1", "11", true)],
      [OTHER.ownerId, reader(OTHER.ownerId, OTHER.repositoryId, false)],
    ]),
    [
      { ...OTHER, owner: "first-owner", ownerId: "1", repositoryId: "11" },
      OTHER,
    ],
  );
  const refresher = createSourceRefresher({
    storage: opened.storage as never,
    readers: [readers],
    nowMs: () => CLOCK_MS,
    onDefect: () => undefined,
  });
  const spentFirst = issueTarget("11", "1");
  const others = issueTarget(OTHER.repositoryId, "3");
  // More of the first owner's than one page holds stand before the other's.
  const more = [2, 3, 4, 5].map((id) => issueTarget("11", String(id)));
  for (const target of [spentFirst, ...more, others])
    deliver(opened.storage, { partition, target });
  await refresher.refreshPending(partition, { limit: 2 });
  // The first owner is asked once, and the other one all the same.
  expect(asked).toEqual([spentFirst, others]);
});

describe("a configuration of several owners", () => {
  const configOf = (change: (sources: Sources) => unknown) => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-hub-owners-"));
    directories.push(cwd);
    const sources = sourcesConfig(cwd);
    return () => readSources(change(sources));
  };

  test("is refused for a repository whose owner has no token file, naming the owner", () => {
    const read = configOf((sources) => {
      const { sources: two } = twoOwners(sources, directories.at(-1) ?? "");
      return {
        ...two,
        github: { ...two.github, owners: two.github.owners.slice(0, 1) },
      };
    });
    expect(read).toThrow(`No token file for GitHub owner ${OTHER.ownerId}`);
  });

  test("is refused when two owners name the same token file", () => {
    const read = configOf((sources) => {
      const { sources: two } = twoOwners(sources, directories.at(-1) ?? "");
      const [first] = two.github.owners;
      return {
        ...two,
        github: {
          ...two.github,
          owners: two.github.owners.map((owner) => ({
            ...owner,
            tokenFile: first?.tokenFile,
          })),
        },
      };
    });
    expect(read).toThrow("Two GitHub owners name the same tokenFile");
  });

  test("is refused at startup when two owners' files lead to one token", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-hub-owners-"));
    directories.push(cwd);
    const { files, sources } = twoOwners(sourcesConfig(cwd), cwd);
    const config = readSources(sources);
    rmSync(files.second);
    symlinkSync(files.first, files.second);
    expect(() => readSourceSecrets(config)).toThrow(
      "Two GitHub owners have the same token",
    );
  });

  test("is refused when one tokenFile would read two owners' repositories", () => {
    const read = configOf((sources) => ({
      ...sources,
      github: {
        ...sources.github,
        repositories: [...sources.github.repositories, OTHER],
      },
    }));
    expect(read).toThrow("One tokenFile reads one owner's repositories");
  });

  test("is refused with a shared registry token beside the owners", () => {
    const read = configOf((sources) => ({
      ...twoOwners(sources, directories.at(-1) ?? "").sources,
      registryTokenFile: sources.registryTokenFile,
    }));
    expect(read).toThrow("leave out registryTokenFile");
  });

  test("is refused for a named registry of an owner without a token file", () => {
    const read = configOf((sources) => {
      const { sources: two } = twoOwners(sources, directories.at(-1) ?? "");
      return {
        ...two,
        registries: sources.registries.map((registry) => ({
          ...registry,
          ownerId: "4242",
        })),
      };
    });
    expect(read).toThrow("No token file for GitHub owner 4242");
  });
});

test("an hour of priority binding checks leaves the reserve to publication", async () => {
  await using hub = await open();
  const subject = {
    kind: "repository",
    forgeId: LOCATION.forgeId,
    ownerId: LOCATION.ownerId,
    repoId: "1001",
  } as const;
  const hour = 3_600_000;
  await hub.clock.advance(hour - (hub.clock.wallMs() % hour) + 1_000);
  for (let check = 0; check < 50; check += 1) {
    const before = hub.sent.length;
    expect(await hub.intake.issues?.scope.check(subject, true)).toMatchObject({
      kind: "served",
    });
    expect(hub.sent.length).toBeGreaterThan(before);
    await hub.clock.advance(65_000);
  }
  expect(await hub.read(LOCATION.owner)).toMatchObject({ ok: true });
});

test("a delivery's binding is proved while GitHub's balance holds background reads back", async () => {
  await using hub = await open();
  hub.state.app = async (request) =>
    request.url.includes("/pulls/")
      ? Response.json(
          {},
          {
            headers: {
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "900",
              "x-ratelimit-reset": String(
                Math.floor(hub.clock.wallMs() / 1000) + 600,
              ),
            },
          },
        )
      : undefined;
  expect(await hub.read(LOCATION.owner)).toMatchObject({ ok: true });
  const event = delivered(
    pullEvent({
      repository: repositoryOf(LOCATION.owner, LOCATION.ownerId, "1001"),
    }),
  );
  expect(await hub.intake.handlers.github?.(event)).toMatchObject({
    status: 202,
    message: { result: "recorded" },
  });
});
