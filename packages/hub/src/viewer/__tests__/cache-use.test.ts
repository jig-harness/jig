import { expect, test } from "bun:test";
import { CACHE_USE_PATH } from "@jig/protocol/cache-use";
import {
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import {
  nativeViewerRepositories,
  viewerRepositories,
} from "../../program/connectors-config.ts";
import type { HubRequest } from "../../server/types.ts";
import { repoPartition } from "../../storage/records.ts";
import { type CacheUseOptions, cacheUseHandler } from "../cache-use.ts";

const NOON = 1_800_000_000_000;
const operator: ViewerAccess = {
  instanceId: "hub",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  grantRevision: 7,
  grantExpiresAtMs: NOON + 3_600_000,
  scopeDigest: `sha256:${"a".repeat(64)}`,
  repositories: [],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
  teamIds: [],
  visibleHostIds: [],
};
const request: HubRequest = {
  instanceId: "hub",
  listener: "feed",
  method: "POST",
  path: CACHE_USE_PATH,
  remoteAddress: "127.0.0.1",
  principal: {
    kind: "front",
    id: "viewer",
    capabilities: operator.capabilities,
    session: { access: operator, authenticatedAtMs: NOON },
  },
  deadlineAtMs: NOON + 100,
  signal: new AbortController().signal,
  passed: () => false,
  query: "",
  recoveryEpoch: 1,
  message: { kind: "health.caching", v: 1, id: "ask", payload: {} },
  rawBody: new Uint8Array(),
};

/** A hub that admits one reader at a time, and counts what it reads. */
function counted(
  verifyAccess: () => ViewerResult<undefined>,
  repositories: readonly string[] = [],
  boundRepositories: CacheUseOptions["boundRepositories"] = [],
  ready = async () => true,
) {
  const clock = { ms: NOON };
  const seen = { reads: 0, purges: 0, departures: 0 };
  /** Runs while the figures are being read. */
  const during: { run?: () => void } = {};
  function* cacheUse() {
    seen.reads += 1;
    during.run?.();
    yield;
    return { repositories, sinceMs: NOON - 1, models: [], modelsLeftOut: 0 };
  }
  let last: Promise<unknown> = Promise.resolve();
  const readViewer = (
    _at: unknown,
    run: (storage: object, turn: () => Promise<void>) => Promise<unknown>,
  ) => {
    const feedPosition = () => ({
      serial: seen.departures,
      purges: seen.purges,
    });
    const storage = { cacheUse, feedPosition };
    const mine = last.then(() => run(storage, () => Promise.resolve()));
    last = mine;
    return mine;
  };
  const { "health.caching": read } = cacheUseHandler({
    hub: {
      ready,
      readViewer,
      workLeftSince: (serial: number) => serial !== seen.departures,
      feedPurgeChanged: ({ purges }: { purges: number }) =>
        purges !== seen.purges,
    },
    viewers: { verifyAccess },
    repositories: [],
    boundRepositories,
    now: () => clock.ms,
  } as unknown as CacheUseOptions);
  return {
    read: async (asked = request) => read(asked),
    clock,
    seen,
    during,
  };
}

test("viewers who ask together share one read, which is kept for a minute", async () => {
  const { read, clock, seen } = counted(() => succeed(undefined));
  await Promise.all([read(), read(), read()]);
  expect(seen.reads).toBe(1);
  clock.ms = NOON + 59_999;
  expect(await read()).toMatchObject({
    message: { payload: { serverTimeMs: NOON } },
  });
  expect(seen.reads).toBe(1);
  clock.ms = NOON + 60_000;
  expect(await read()).toMatchObject({
    message: { payload: { serverTimeMs: NOON + 60_000 } },
  });
  expect(seen.reads).toBe(2);
});

test("a viewer whose access ends while the figures are read gets none", async () => {
  let checks = 0;
  const { read, seen } = counted(() =>
    ++checks === 1
      ? succeed(undefined)
      : { ok: false, code: "grant-changed", reason: "ended" },
  );
  expect(
    await read().then(
      () => "told",
      () => "refused",
    ),
  ).toBe("refused");
  expect(seen.reads).toBe(1);
});

test("figures are read again once a purge ended measurements", async () => {
  const { read, seen } = counted(() => succeed(undefined));
  await read();
  seen.purges += 1;
  await read();
  expect(seen.reads).toBe(2);
});

test("figures are read again once work was moved away or deleted", async () => {
  const { read, seen } = counted(() => succeed(undefined));
  await read();
  seen.departures += 1;
  await read();
  expect(seen.reads).toBe(2);
});

test("work that goes while the figures are read refuses them", async () => {
  const { read, seen, during } = counted(() => succeed(undefined));
  during.run = () => {
    seen.departures += 1;
  };
  expect(
    await read().then(
      () => "told",
      () => "refused",
    ),
  ).toBe("refused");
});

test("figures resting on work outside the grant are withheld", async () => {
  const { read } = counted(() => succeed(undefined), ["removed-repository"]);
  expect(await read()).toMatchObject({
    message: { payload: { withheld: true, models: [] } },
  });
});

test("a hub that another one replaces while the figures are read tells none", async () => {
  let checks = 0;
  const { read, seen } = counted(
    () => succeed(undefined),
    [],
    [],
    async () => ++checks === 1,
  );
  expect(
    await read().then(
      () => "told",
      () => "refused",
    ),
  ).toBe("refused");
  expect(seen.reads).toBe(1);
});

test("work of a connector's repository is shown to a viewer who has that repository", async () => {
  const native = [{ repositoryId: "1001", repoId: "sample/widgets" }];
  const connector = {
    sourceInstanceId: "forge.example",
    repositoryId: "2001",
    name: "sample/private",
    formerNames: [],
  };
  const bound = viewerRepositories(
    { repositories: [connector], snapshotKeys: [] },
    native,
  );
  const restsOn = ["2001", repoPartition("forge.example", "2001")];
  const asked = (repositories: readonly string[]): HubRequest => ({
    ...request,
    principal: {
      kind: "front",
      id: "viewer",
      capabilities: operator.capabilities,
      session: {
        access: { ...operator, repositories: [...repositories] },
        authenticatedAtMs: NOON,
      },
    },
  });
  const withheld = async (
    boundRepositories: CacheUseOptions["boundRepositories"],
    granted: readonly string[],
  ) => {
    const { read } = counted(
      () => succeed(undefined),
      restsOn,
      boundRepositories,
    );
    const { message } = await read(asked(granted));
    return (message as { payload: { withheld: boolean } }).payload.withheld;
  };
  expect(await withheld(bound, ["sample/private"])).toBe(false);
  expect(await withheld(bound, ["sample/widgets"])).toBe(true);
  // The Hub's own bindings alone do not name it.
  expect(
    await withheld(nativeViewerRepositories(native), ["sample/private"]),
  ).toBe(true);
});
