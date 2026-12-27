// Scope: the intake as the Hub program composes it, over a provisioned SQLite
// storage, a scripted clock and a fake GitHub: which registry binds a source,
// when its partitions appear, and how a held source comes back.
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { IntakeDefect } from "../../packages/hub/src/intake/index.ts";
import type { CredentialChange } from "../../packages/hub/src/program/credential-refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import { generateCheckpointKeyPair } from "../../packages/hub/src/core/source-bindings/signing.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openIntakeStorage } from "./hub-intake-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  ISSUE_PARTITION,
  openSources,
  pullDelivery,
  REPO_PARTITION,
  SECRETS,
  sourcesConfig,
  TOKENS,
  until,
} from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

const INSTANCE = "test-hub";
const PULL = '["pull",7]';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A request whose answer never comes. Only its signal ends it. */
function unanswered(signal: AbortSignal | null | undefined) {
  const { promise, reject } = Promise.withResolvers<Response>();
  const end = () => reject(signal?.reason);
  if (signal?.aborted) end();
  else signal?.addEventListener("abort", end);
  return promise;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** A response body stream that keeps the loopback flight counter held until the
 * caller finishes reading or cancels it, so `settle` never lets scripted time
 * outrun an in-progress stream read. */
function trackedBody(
  bytes: Uint8Array,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  let sent = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    onDone();
  };
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        return;
      }
      controller.close();
      release();
    },
    cancel() {
      release();
    },
  });
}

type Changes = (
  sources: ReturnType<typeof sourcesConfig>,
) => Record<string, unknown>;

async function open(
  change: Changes = (sources) => sources,
  options: { refuse?: boolean; registryToken?: string; silent?: boolean } = {},
) {
  const apis = await openSources(INSTANCE);
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-sources-"));
  directories.push(cwd);
  const sources = sourcesConfig(cwd, apis.registry);
  if (options.registryToken !== undefined)
    writeFileSync(sources.registryTokenFile, options.registryToken);
  const opened = openIntakeStorage();
  const { db } = opened;
  const clock = createScriptedClock({
    wallMs: Temporal.Now.instant().epochMilliseconds,
  });
  const defects: IntakeDefect[] = [];
  const credentials: CredentialChange[] = [];
  const added: string[] = [];
  const sent: { url: string; method: string; credential: string | null }[] = [];
  // The recovered storage adds what the SQLite one leaves to its coordinator.
  const storage = {
    ...opened.storage,
    fence: { instanceId: INSTANCE, coordinatorFenceToken: 1, recoveryEpoch: 1 },
    serving: () => true,
    noteRegistry: async () => ({ ok: true, changed: false }),
    async addPartition(partition: string) {
      if (options.refuse) return { ok: false, code: "recovery-paused" };
      added.push(partition);
      db.query(
        "INSERT OR IGNORE INTO partition_head VALUES (?, ?, 0, NULL, NULL)",
      ).run(partition, partition.split(":")[0] ?? "");
      return { ok: true, changed: true };
    },
  } as unknown as RecoveredHubStorage;
  let inFlight = 0;
  let idle = Promise.withResolvers<void>();
  idle.resolve();
  const trackStart = () => {
    if (inFlight === 0) idle = Promise.withResolvers<void>();
    inFlight += 1;
  };
  const trackDone = () => {
    inFlight -= 1;
    if (inFlight === 0) idle.resolve();
  };
  const intake = connectSources({
    config: readSources(change(sources)),
    secrets: SECRETS,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: (url, init) => {
      sent.push({
        url,
        method: init.method ?? "GET",
        credential: new Headers(init.headers).get("authorization"),
      });
      if (options.silent) return unanswered(init.signal);
      trackStart();
      let bodyTracked = false;
      const { host, pathname, search } = new URL(url);
      return fetch(
        new URL(
          `/${host}${pathname}${search}`,
          apis.start.env.JIG_TEST_SOURCES_URL,
        ),
        init,
      )
        .then(async (response) => {
          const bytes = new Uint8Array(await response.arrayBuffer());
          const hasBody =
            response.body !== null && !NULL_BODY_STATUSES.has(response.status);
          let body: ReadableStream<Uint8Array> | null = null;
          if (hasBody) {
            bodyTracked = true;
            body = trackedBody(bytes, trackDone);
          }
          return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        })
        .finally(() => {
          if (!bodyTracked) trackDone();
        });
    },
    onDefect: (defect) => defects.push(defect),
    onCredential: (change) => credentials.push(change),
  });
  /** Wait with a deadline for every in-flight loopback request to finish. */
  async function settle(deadlineMs = 5_000) {
    const end = performance.now() + deadlineMs;
    for (;;) {
      if (inFlight > 0) {
        const remaining = end - performance.now();
        if (remaining <= 0)
          throw new Error(
            `loopback still in flight after ${deadlineMs} ms: ${JSON.stringify(defects)}`,
          );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            idle.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (inFlight === 0) return;
    }
  }
  return {
    ...apis,
    sources,
    db,
    clock,
    storage,
    defects,
    credentials,
    added,
    sent,
    intake,
    settle,
    /** A healthy registry check must finish before the next clock step, even
     * when it is between requests. The settle deadline still bounds the wait. */
    trackScopeChecks() {
      const scope = intake.issues?.scope;
      if (!scope) throw new Error("Missing GitHub source for scope checks");
      const check = scope.check.bind(scope);
      scope.check = async (...asked) => {
        trackStart();
        try {
          return await check(...asked);
        } finally {
          trackDone();
        }
      };
    },
    /** One verified delivery, as the listener hands it on. */
    deliver: (overrides: Record<string, unknown> = {}) => {
      const { body } = pullDelivery(overrides);
      return intake.handlers.github?.({
        rawBody: new TextEncoder().encode(body),
        message: JSON.parse(body),
        signal: new AbortController().signal,
      } as never);
    },
    /** Let the Hub's time pass until `check` holds. */
    async pass(check: () => boolean, limitMs: number) {
      await settle();
      for (let passed = 0; passed < limitMs; passed += 1_000) {
        if (check()) return passed;
        await clock.advance(1_000);
        // The loopback answers take real time.
        await settle();
      }
      throw new Error(
        `nothing after ${limitMs} ms: ${JSON.stringify(defects)}`,
      );
    },
    async [Symbol.asyncDispose]() {
      await apis[Symbol.asyncDispose]();
      opened[Symbol.dispose]();
    },
  };
}

type OpenHub = Awaited<ReturnType<typeof open>>;

const gap = (db: Database) =>
  (db
    .query(
      `SELECT json_extract(body,'$.reason') AS reason,
           json_extract(body,'$.status') AS status FROM event_record
         WHERE p=? AND entity=? AND family='coverage-gap'
         ORDER BY revision DESC LIMIT 1`,
    )
    .get(REPO_PARTITION, PULL) as {
    reason: string;
    status: string;
  } | null) ?? { reason: "", status: "" };
const hasRow = (db: Database) =>
  db.query("SELECT 1 FROM source_item WHERE p=?").get(REPO_PARTITION) !== null;

// By convention nothing records who read a ruleset's bypass list, so only a
// token that can see that list proves such a registry is protected.
const OWNER_TOKEN = { registryToken: "admin" };

test("an owner without a configured registry is bound by the conventional one", async () => {
  await using hub = await open(
    (sources) => ({ ...sources, registries: [], linear: undefined }),
    OWNER_TOKEN,
  );
  await using _running = hub.intake.start();
  // The initial binding starts immediately. Let its loopback requests finish
  // without advancing the scripted clock that sets their deadlines.
  await until(
    "the initial source binding",
    () => hub.added.length >= 2 || hub.defects.length > 0,
    3_000,
  );
  expect(hub.added).toEqual([REPO_PARTITION, ISSUE_PARTITION]);
  expect(hub.registry.fake.operations()).toContain(
    "GET repos/example-owner/.jig-hub-authority",
  );
  expect(hub.defects).toEqual([]);
});

test("the conventional registry is looked for again after a while", async () => {
  await using hub = await open(
    (sources) => ({ ...sources, registries: [], linear: undefined }),
    OWNER_TOKEN,
  );
  const discoveries = () =>
    hub.registry.fake
      .operations()
      .filter((name) => name === "GET repos/example-owner/.jig-hub-authority")
      .length;
  for (const [waitMs, expected] of [
    [0, 1],
    [61_000, 1],
    [300_000, 2],
  ] as const) {
    await hub.clock.advance(waitMs);
    await hub.deliver();
    expect(discoveries()).toBe(expected);
  }
});

test("the start asks nothing about a pull request that merged before the update", async () => {
  await using hub = await open((sources) => ({
    ...sources,
    linear: undefined,
  }));
  const mergedAt = Temporal.Now.instant().subtract({ hours: 48 }).toString();
  hub.state.pull = {
    state: "MERGED",
    mergedAt,
    closedAt: mergedAt,
    mergeCommit: {
      oid: "c".repeat(40),
      parents: { nodes: [{ oid: "d".repeat(40) }] },
    },
  };
  // No listing names it any more.
  hub.openPulls([]);
  hub.showPulls(
    () => undefined,
    () => [],
  );
  const item = () =>
    hub.db.query("SELECT * FROM source_item WHERE item=?").get(PULL);
  hub.trackScopeChecks();
  await using _running = hub.intake.start();
  await until("the source binding", () => hub.added.length >= 2);
  await hub.deliver();
  await hub.pass(() => item() !== null, 60_000);
  // As an earlier release left it: the pull request without its review.
  hub.db.run("DELETE FROM observation WHERE source='forge-review-page'");
  const left = item();
  // The hourly scan reads it, as it reads every pull request.
  const endsAtMs = hub.clock.wallMs() + 1_800_000;
  await hub.pass(() => hub.clock.wallMs() >= endsAtMs, 1_900_000);
  expect(item()).toEqual(left);
  expect(
    hub.db
      .query("SELECT 1 FROM observation WHERE source='forge-review-page'")
      .all(),
  ).toEqual([]);
  expect(hub.defects).toEqual([]);
});

/** GitHub's answer when the owner has no registry by the convention. */
const absentRegistry = ({ url }: Request) =>
  url.endsWith("/repos/example-owner/.jig-hub-authority")
    ? Response.json({ message: "Not Found" }, { status: 404 })
    : undefined;

/** Past the reuse of a verified answer and of a discovered registry. */
const REDISCOVERY_MS = 361_000;

test.each([
  ["that was rewritten", "history-rewritten", (hub: OpenHub) => hub.rewrite()],
  [
    "whose default branch moved",
    "registry-moved",
    async ({ registry: { repository } }: OpenHub) => {
      const head = repository.refs.get("refs/heads/main") ?? "";
      repository.refs.set("refs/heads/trunk", head);
      repository.defaultBranch = "trunk";
    },
  ],
  [
    "that cannot be seen any more",
    "registry-undiscovered",
    async ({ state }: OpenHub) => {
      state.app = async (request) => absentRegistry(request);
    },
  ],
])(
  "a conventional registry %s binds nothing more",
  async (_, cause, change) => {
    await using hub = await open(
      (sources) => ({ ...sources, registries: [], linear: undefined }),
      OWNER_TOKEN,
    );
    expect(await hub.deliver()).toMatchObject({ status: 202 });
    await change(hub);
    // Looking for it again makes nothing of the change acceptable.
    for (let look = 0; look < 2; look += 1) {
      await hub.clock.advance(REDISCOVERY_MS);
      await expect(
        (async () => await hub.deliver({ action: `look-${look}` }))(),
      ).rejects.toThrow();
      expect(hub.defects.at(-1)?.cause).toContain(cause);
    }
  },
);

describe("a registry with a signed checkpoint", () => {
  /** Deliver once the registry holds a checkpoint. */
  async function withCheckpoint(
    named: boolean,
    ownerOf: (owner: string) => string | undefined,
  ) {
    const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
    const hub = await open((sources) => {
      const ownerId = ownerOf(LOCATION.ownerId);
      const [repository] = sources.github.repositories;
      const { tokenFile, ...github } = sources.github;
      const { registryTokenFile, ...shared } = sources;
      return {
        ...shared,
        ...(named ? {} : { registries: [], linear: undefined }),
        github: {
          ...github,
          // Each owner reads with its own token, its registry too.
          owners: [
            { ownerId: LOCATION.ownerId, tokenFile: registryTokenFile },
            { ownerId: "9999", tokenFile },
          ],
          repositories: [
            repository,
            {
              ...repository,
              owner: "other-owner",
              name: "other-repo",
              ownerId: "9999",
              repositoryId: "1003",
            },
          ],
        },
        ...(ownerId === undefined
          ? {}
          : { checkpointKeys: [{ ownerId, ...publicKey }] }),
      };
    }, OWNER_TOKEN);
    const made = await createSourceBindings({
      store: hub.registry.store({ as: "admin" }),
      location: LOCATION,
      nowMs: hub.registry.clock.nowMs,
      checkpointKeys: [publicKey],
    }).checkpoint({ signer });
    expect(made).toMatchObject({ commitOid: expect.any(String) });
    return hub;
  }

  test.each([
    ["named", true],
    ["conventional", false],
  ])(
    "binds through a %s entry when its key is configured",
    async (_, named) => {
      await using hub = await withCheckpoint(named, (owner) => owner);
      expect(await hub.deliver()).toMatchObject({ status: 202 });
    },
  );

  test.each([
    ["no key", () => undefined],
    ["only another owner's key", () => "9999"],
  ])("binds nothing with %s", async (_, ownerOf) => {
    await using hub = await withCheckpoint(true, ownerOf);
    await expect((async () => await hub.deliver())()).rejects.toThrow();
    expect(hub.defects.at(-1)?.cause).toContain("checkpoint-untrusted");
  });
});

test("deliveries at one time share one verification of their source", async () => {
  await using hub = await open();
  const before = hub.registry.fake.requests.length;
  await Promise.all(
    ["a", "b", "c", "d"].map((action) => hub.deliver({ action })),
  );
  const sent = hub.registry.fake.requests.length - before;
  expect(sent).toBeGreaterThan(0);
  // The reuse of verified answers is sized for this many.
  expect(sent).toBeLessThanOrEqual(20);
});

test("the owner's check reads a repository with the GitHub source's token, and only reads", async () => {
  await using hub = await open();
  const { forge } = hub.intake;
  const bounds = {
    path: "repos/example-owner/sample/pulls/7",
    signal: new AbortController().signal,
    deadlineAt: hub.clock.wallMs() + 10_000,
  };
  await forge?.rest(bounds);
  expect(hub.sent).toEqual([
    {
      url: `https://api.github.com/${bounds.path}`,
      method: "GET",
      credential: `Bearer ${TOKENS.github}`,
    },
  ]);
  expect(await forge?.rest({ ...bounds, method: "PATCH" })).toMatchObject({
    ok: false,
  });
  expect(hub.sent).toHaveLength(1);
  await using linearOnly = await open((sources) => ({
    ...sources,
    github: undefined,
  }));
  expect(linearOnly.intake.forge).toBeUndefined();
});

test("a conventional registry of another owner binds nothing", async () => {
  await using hub = await open(
    (sources) => ({
      ...sources,
      registries: [],
      linear: undefined,
      github: {
        ...sources.github,
        repositories: sources.github.repositories.map((repository) => ({
          ...repository,
          ownerId: "9999",
        })),
      },
    }),
    OWNER_TOKEN,
  );
  await using _running = hub.intake.start();
  await hub.pass(() => hub.defects.length > 0, 60_000);
  expect(hub.defects[0]).toMatchObject({
    stage: "scope",
    cause: expect.stringContaining("registry-undiscovered"),
  });
  expect(hub.added).toEqual([]);
});

test("a source without a registry is read soon after the operator binds it", async () => {
  await using hub = await open(
    ({ registries: _, registryTokenFile: __, linear: ___, ...sources }) =>
      sources,
  );
  hub.state.app = async (request) => absentRegistry(request);
  let bound = false;
  hub.storage.storedSource = () =>
    bound
      ? {
          confirmed: true,
          record: {
            schemaVersion: 1,
            mode: "managed",
            pinnedInstanceId: INSTANCE,
            authorityGeneration: 1,
            updatedAtMs: 1,
            priorDigest: null,
          },
        }
      : undefined;
  hub.storage.bindSource = async () => {
    bound = true;
    return { ok: true, changed: true };
  };
  await using _running = hub.intake.start();
  await hub.pass(() => hub.defects.length > 0, 60_000);
  expect(hub.defects[0]).toMatchObject({ stage: "scope", cause: "not-bound" });
  expect(hub.asked).toEqual([]);

  await hub.intake.bindings.bind("example-owner/sample", "operator");
  // An unbound source is otherwise checked again after five minutes.
  await hub.pass(() => hub.asked.includes("JigOpenIssues"), 60_000);
  expect(hub.added).toEqual([REPO_PARTITION, ISSUE_PARTITION]);
});

test("a store that never bound the owner is not written for a registry's answer", async () => {
  await using hub = await open();
  hub.storage.noteRegistry = async () => ({
    ok: false,
    code: "recovery-paused",
  });
  await using _running = hub.intake.start();
  // As above, without moving the clock that sets the registry's deadline.
  await until(
    "the initial source binding",
    () => hub.added.length >= 3 || hub.defects.length > 0,
    3_000,
  );
  expect(hub.defects).toEqual([]);
});

test("a pull request with another Hub's mark is read again until the mark is kept", async () => {
  await using hub = await open(
    ({ registries: _, registryTokenFile: __, linear: ___, ...sources }) =>
      sources,
  );
  hub.storage.storedSource = () => ({
    confirmed: true,
    record: {
      schemaVersion: 1,
      mode: "managed",
      pinnedInstanceId: INSTANCE,
      authorityGeneration: 1,
      updatedAtMs: 1,
      priorDigest: null,
    },
  });
  hub.state.pull = {
    createdAt: "2026-12-16T10:00:00Z",
    headRefName: "jig/issue-12-1",
    headRepository: { databaseId: REPO_ID },
    body: `Says two.\n\n<!-- jig:publication ${"0".repeat(32)} -->\n<!-- jig:hub hub-b -->`,
  };
  const asked: string[] = [];
  let keeps = false;
  hub.storage.noteOtherHub = async ({ instanceId }) => {
    asked.push(instanceId);
    return keeps
      ? { ok: true, changed: true }
      : { ok: false, code: "recovery-paused" };
  };
  await using _running = hub.intake.start();
  await hub.pass(() => asked.length > 0, 60_000);
  expect(hasRow(hub.db)).toBe(false);

  keeps = true;
  const refused = asked.length;
  // The next hourly reading asks for it again.
  await hub.pass(() => hasRow(hub.db), 3_700_000);
  expect(asked.length).toBeGreaterThan(refused);
  expect(asked).toContain("hub-b");
  expect(hub.defects).toContainEqual(
    expect.objectContaining({ stage: "scope", cause: "another-hub" }),
  );
});

test("a delivery finds the partitions of its source, or is sent again", async () => {
  {
    await using hub = await open();
    // The schedule has not run: the delivery itself binds its source.
    expect(await hub.deliver()).toMatchObject({ status: 202 });
    expect(hub.added).toEqual([REPO_PARTITION, ISSUE_PARTITION]);
    expect(await hub.deliver()).toMatchObject({ status: 200 });
    expect(hub.added).toHaveLength(2);
  }
  await using paused = await open(undefined, { refuse: true });
  await expect((async () => await paused.deliver())()).rejects.toThrow(
    "The Hub cannot verify its recovery state",
  );
  // Verifying the binding took requests from the hour. The delivery left nothing.
  expect(
    paused.db
      .query("SELECT 1 FROM event_record WHERE family<>'outbound-budget'")
      .all(),
  ).toEqual([]);
});

test("deliveries and a connector's reports at one time become one read", async () => {
  await using hub = await open();
  await using _running = hub.intake.start();
  const pulls = () => hub.asked.filter((name) => name === "JigPull").length;
  await hub.deliver();
  await hub.pass(() => hasRow(hub.db), 120_000);
  await hub.pass(() => false, 60_000).catch(() => undefined);
  const before = pulls();
  // All three hints are durable before the reader wakes.
  const observedAtMs = hub.clock.wallMs();
  const report = (sourceRevision: number) =>
    hub.storage.recordSourceObservation({
      kind: "forge",
      trust: "connector",
      coverage: "unknown",
      repositoryId: "1001",
      observation: {
        sourceInstanceId: "github.com",
        repo: "example-owner/sample",
        prNumber: 7,
        sourceRevision,
        observedAtMs,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        mergeableState: "unknown",
        unresolvedThreadCount: 0,
      },
    });
  expect(await report(1)).toMatchObject({ ok: true, changed: true });
  expect(await report(2)).toMatchObject({ ok: true, changed: true });
  expect(await hub.deliver({ action: "labeled" })).toMatchObject({
    status: 202,
  });
  hub.intake.wake();
  hub.intake.wake();
  await hub.pass(() => pulls() > before, 60_000);
  await hub.pass(() => false, 60_000).catch(() => undefined);
  expect(pulls()).toBe(before + 1);
  // A report the Hub already has is not news.
  expect(await report(2)).toMatchObject({ ok: true, changed: false });
  hub.intake.wake();
  await hub.pass(() => false, 60_000).catch(() => undefined);
  expect(pulls()).toBe(before + 1);
});

test("a source that comes back is asked one question, then read again", async () => {
  await using hub = await open();
  hub.state.down = true;
  await hub.deliver();
  await using _running = hub.intake.start();
  await hub.pass(() => gap(hub.db).status === "open", 60_000);
  await hub.settle();
  const { asked } = hub;
  // While the hold lasts nothing but its recovery check is sent.
  const before = asked.filter((name) => name.startsWith("JigPull")).length;
  await hub.pass(() => asked.includes("JigProbe"), 120_000);
  expect(asked.filter((name) => name.startsWith("JigPull"))).toHaveLength(
    before,
  );
  hub.state.down = false;
  await hub.pass(() => hasRow(hub.db), 1_200_000);
  expect(gap(hub.db).status).toBe("closed");
});

test("a token that ended sends nothing, and the Hub reads again soon after its renewal", async () => {
  await using hub = await open();
  const { registryTokenFile, github } = hub.sources;
  const renew = (seconds: number) => {
    const end = Temporal.Now.instant().add({ seconds });
    writeFileSync(registryTokenFile, `${TOKENS.registry}\n${end}\n`);
    writeFileSync(github.tokenFile, `${TOKENS.github}\n${end}\n`);
  };
  await hub.deliver();
  renew(-1);
  hub.sent.length = 0;
  // The answer of the delivery's own check is still good for a moment.
  await using _running = hub.intake.start();
  await hub.pass(() => gap(hub.db).status === "open", 60_000);
  // Give each renewal check time to settle before the clock reaches the next.
  for (let elapsed = 0; elapsed < 600_000; elapsed += 1_000) {
    await hub.clock.advance(1_000);
    await hub.settle();
  }
  expect(hub.sent).toEqual([]);

  renew(3_600);
  hub.trackScopeChecks();
  await hub.pass(() => hasRow(hub.db), 120_000);
  expect(gap(hub.db).status).toBe("closed");
});

test("a token GitHub refuses shows on Health with what to do until GitHub answers it again", async () => {
  // One owner and its only repository: the notice cannot go through it.
  await using hub = await open((sources) => ({
    ...sources,
    linear: undefined,
  }));
  const { github } = hub.sources;
  const renewals = () =>
    hub.intake.sourceHealth([String(REPO_ID)]).tokenRenewals;
  // A static token has nothing to renew, so Health says nothing of it.
  expect(renewals()).toBeUndefined();
  await hub.deliver();
  writeFileSync(github.tokenFile, "revoked-token\n");
  await using _running = hub.intake.start();
  await hub.pass(() => gap(hub.db).status === "open", 60_000);
  expect(gap(hub.db).reason).toBe("access-missing");
  expect(renewals()).toEqual([
    expect.objectContaining({
      ownerId: LOCATION.ownerId,
      state: "failed",
      reason: expect.stringMatching(/GitHub refuses.*replace or renew/i),
    }),
  ]);
  expect(JSON.stringify(renewals())).not.toContain(github.tokenFile);
  expect(hub.credentials).toEqual([
    expect.objectContaining({
      source: "github",
      ownerId: LOCATION.ownerId,
      refused: true,
    }),
  ]);

  // The next delivery is read with the replaced token, and Health clears.
  writeFileSync(github.tokenFile, `${TOKENS.github}\n`);
  await hub.deliver({ action: "labeled" });
  await hub.pass(() => renewals() === undefined, 120_000);
  expect(hub.credentials.map(({ refused }) => refused)).toEqual([true, false]);
});

test("a registry token GitHub refuses at the start shows on Health though no read runs", async () => {
  await using hub = await open(
    (sources) => ({ ...sources, linear: undefined }),
    { registryToken: "revoked-token\n" },
  );
  const renewals = () =>
    hub.intake.sourceHealth([String(REPO_ID)]).tokenRenewals;
  await using _running = hub.intake.start();
  await hub.pass(() => renewals() !== undefined, 60_000);
  expect(renewals()).toEqual([
    expect.objectContaining({
      ownerId: LOCATION.ownerId,
      state: "failed",
      reason: expect.stringContaining("shared registry token file"),
    }),
  ]);
  expect(hub.credentials).toEqual([
    expect.objectContaining({
      source: "registry",
      ownerId: null,
      refused: true,
    }),
  ]);
});

const readsOf = (hub: OpenHub) =>
  hub.intake.sourceHealth([String(REPO_ID)]).sourceReads ?? [];
const readOf = (hub: OpenHub, kind: string) =>
  readsOf(hub).find(({ source }) => source === kind);

test("a key Linear refuses shows on Health with what to do until Linear answers it again", async () => {
  await using hub = await open();
  const { tokenFile } = hub.sources.linear;
  const { JigLinearOpenIssues: openIssues } = hub.answers;
  if (!openIssues) throw new Error("the fixture lists a team's issues");
  hub.answers.JigLinearChangedIssues = openIssues;
  writeFileSync(tokenFile, "revoked-key\n");
  expect(readOf(hub, "linear")).toMatchObject({ state: "waiting" });
  await using _running = hub.intake.start();
  await hub.pass(() => readOf(hub, "linear")?.state === "refused", 120_000);
  expect(readOf(hub, "linear")?.reason).toMatch(
    /Linear refuses.*Replace the Linear token file/,
  );
  // GitHub's reads go on, and Health says so.
  await hub.pass(() => readOf(hub, "github")?.state === "ok", 120_000);
  expect(JSON.stringify(readsOf(hub))).not.toContain("revoked-key");
  expect(JSON.stringify(readsOf(hub))).not.toContain(tokenFile);

  writeFileSync(tokenFile, `${TOKENS.linear}\n`);
  await hub.pass(() => readOf(hub, "linear")?.state === "ok", 1_200_000);
  expect(readOf(hub, "linear")?.readAtMs).toBeGreaterThan(0);
});

test("the time to an effect counts from the delivery's receipt, not from the start that read it", async () => {
  await using hub = await open((sources) => ({
    ...sources,
    linear: undefined,
  }));
  // Received while nothing reads: the Hub was stopping.
  await hub.deliver();
  await hub.clock.advance(180_000);
  await using _running = hub.intake.start();
  await hub.pass(
    () => readOf(hub, "github")?.deliveries !== undefined,
    180_000,
  );
  const took = readOf(hub, "github")?.deliveries;
  expect(took?.count).toBe(1);
  expect(took?.slowestMs).toBeGreaterThanOrEqual(180_000);
  expect(took?.averageMs).toBe(took?.slowestMs);
});

test("a stop waits for no delivery that has had no effect yet", async () => {
  await using hub = await open(
    (sources) => ({ ...sources, linear: undefined }),
    { silent: true },
  );
  const receipt = '{"kind":"delivery","entity":"waiting","version":1}';
  hub.db
    .query("INSERT OR IGNORE INTO partition_head VALUES (?,'repo',0,NULL,NULL)")
    .run(REPO_PARTITION);
  hub.db
    .query("INSERT INTO event_record VALUES (?,'delivery','waiting',1,?,1,?)")
    .run(REPO_PARTITION, PULL, receipt);
  const running = hub.intake.start();
  // The scripted clock stands still, so only the stop itself can end this.
  await running[Symbol.asyncDispose]();
  expect(readOf(hub, "github")?.deliveries).toBeUndefined();
});

const shortOf = (hub: OpenHub, repositoryId = REPO_ID) =>
  hub.intake.sourceHealth([String(repositoryId)]).degradedSources;

test("Health names a source whose sign-in is missing at the start, though an earlier run read it whole", async () => {
  await using hub = await open(
    (sources) => ({ ...sources, linear: undefined }),
    { registryToken: "" },
  );
  expect(shortOf(hub)).toEqual(["example-owner/sample"]);
  for (const [partition, binding] of [
    [REPO_PARTITION, '{"kind":"pulls"}'],
    [ISSUE_PARTITION, `{"kind":"issues","namespace":"${REPO_ID}"}`],
  ] as const)
    hub.db
      .query(
        "INSERT INTO event_record VALUES (?,'inventory-scan','earlier',1,?,1,'{\"completedAtMs\":1}')",
      )
      .run(partition, binding);
  expect(shortOf(hub)).toEqual([]);
  await using _running = hub.intake.start();
  await hub.pass(
    () => hub.defects.some(({ stage }) => stage === "scope"),
    60_000,
  );
  expect(shortOf(hub)).toEqual(["example-owner/sample"]);
  expect(shortOf(hub, 9)).toEqual([]);
});

test("holding the clock for a scope check changes nothing the check is asked", async () => {
  await using hub = await open();
  const scope = hub.intake.issues?.scope;
  if (!scope) throw new Error("Missing GitHub source for scope checks");
  const seen: Parameters<typeof scope.check>[] = [];
  scope.check = async (...asked) => {
    seen.push(asked);
    return { kind: "outside" };
  };
  hub.trackScopeChecks();
  const { signal } = new AbortController();
  const subject = {
    kind: "repository",
    forgeId: LOCATION.forgeId,
    ownerId: LOCATION.ownerId,
    repoId: String(REPO_ID),
  } as const;
  expect(await scope.check(subject, true, signal)).toEqual({ kind: "outside" });
  expect(seen).toEqual([[subject, true, signal]]);
  expect(seen[0]?.[2]).toBe(signal);
});

test("Health names a source whose listing is refused, until it is listed again", async () => {
  await using hub = await open((sources) => ({
    ...sources,
    linear: undefined,
  }));
  const { tokenFile } = hub.sources.github;
  const listings = () =>
    hub.asked.filter((name) => name === "JigOpenIssues").length;
  // Hold the clock while the healthy registry check runs, so none of its
  // requests starts past the deadline of the check.
  hub.trackScopeChecks();
  await using _running = hub.intake.start();
  // The first listing and the first scans run side by side, and Health needs
  // them all.
  await hub.pass(() => listings() > 0 && shortOf(hub).length === 0, 120_000);
  expect(hub.refused).toEqual([]);
  writeFileSync(tokenFile, "not-the-token");
  // The next whole scan is an hour away. The next listing is not.
  await hub.pass(
    () => hub.refused.includes("JigOpenIssues") && shortOf(hub).length > 0,
    600_000,
  );
  expect(shortOf(hub)).toEqual(["example-owner/sample"]);
  const before = listings();
  writeFileSync(tokenFile, TOKENS.github);
  await hub.pass(
    () => shortOf(hub).length === 0 && listings() > before,
    1_800_000,
  );
  expect(shortOf(hub)).toEqual([]);
});

test("a stop does not wait for a registry that never answers", async () => {
  await using hub = await open(undefined, { silent: true });
  const running = hub.intake.start();
  await hub.clock.advance(1_000);
  let stopped = false;
  const stop = running[Symbol.asyncDispose]().then(() => {
    stopped = true;
  });
  // Far less than the time one request may take.
  await hub.pass(() => stopped, 3_000);
  await stop;
  // The requests that the stop ended say nothing about the source, and a hold
  // would still be there at the next start.
  expect(
    hub.db.query("SELECT 1 FROM event_record WHERE family='breaker'").all(),
  ).toEqual([]);
});
