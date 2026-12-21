import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { browser } from "../../packages/protocol/src/bindings/browser.ts";
import {
  type ViewerBatchReply,
  type ViewerSnapshotReply,
  VIEWER_ICONS_ACCEPT,
  WORK_TIMING_ACCEPT,
} from "../../packages/protocol/src/contract/entry.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import {
  BatchAssembly,
  SnapshotAssembly,
} from "../../packages/app/src/viewer-state.ts";
import { createGithubBudget } from "../../packages/hub/src/adapters/sources/github-budget.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import {
  boundRepoIcons,
  MAX_FEED_REPLY_BYTES,
  MAX_REPO_ICONS_BYTES,
} from "../../packages/hub/src/adapters/viewer/icon-budget.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import {
  createGithubReader,
  createRepoIconStore,
} from "../../packages/hub/src/intake/index.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  BASE,
  FORGE,
  openBindings,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import { openReads, REPOSITORY, success } from "./hub-read-fixture.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import { asAlice, ask, frame } from "./hub-viewer-requests.ts";
import { openWork, WIDGETS } from "./hub-work-fixture.ts";

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
const SVG_URI = `data:image/svg+xml;base64,${Buffer.from(SVG, "utf8").toString("base64")}`;
const BLOB_OID = "a".repeat(40);
const HUB_SHA = "d".repeat(40);

test("repoIcon sends zero GitHub requests when the 20% GitHub budget reserve is in force", async () => {
  let now = CLOCK_MS;
  const resetSec = Math.floor((now + 1_800_000) / 1_000);
  const githubBudget = createGithubBudget(() => now);
  const { scope } = await openBindings();
  const harness = createHarness({ capacity: 100 });
  const clock = { ...harness.clock, wallMs: () => now };
  const governed = { ...harness, clock };

  let httpCalls = 0;
  const { send } = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "ghp_test",
    clock,
    budget: harness.budget,
    store: harness.store,
    requestId: () => uniqueRequestId("http"),
    githubBudget,
    async fetch() {
      httpCalls += 1;
      // Report remaining=900 out of 5000 (below the 20% reserve of 1000).
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              databaseId: REPO_ID,
              nameWithOwner: "Example-Owner/Sample",
              owner: { databaseId: OWNER_ID },
              defaultBranchRef: { name: "main", target: { oid: BASE } },
              ref: null,
              config: null,
              p0: {
                oid: BLOB_OID,
                byteSize: SVG.length,
                isBinary: false,
                isTruncated: false,
                text: SVG,
              },
            },
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "900",
            "x-ratelimit-reset": String(resetSec),
          },
        },
      );
    },
  });

  const reader = createGithubReader({
    governed,
    key: TRACKER,
    scope,
    requestId: () => uniqueRequestId("icon-budget"),
    transport: send,
    forgeId: FORGE,
    repositories: [REPOSITORY],
  });

  // First call runs before GitHub headers are known and caches the icon.
  let currentSha = BASE;
  const store = createRepoIconStore({
    repositories: [REPOSITORY],
    nowMs: () => now,
    reader: {
      knownBase: () => ({ baseBranch: "main", baseSha: currentSha }),
      repoIcon: (id, signal) =>
        reader.repoIcon?.(id, signal) ?? Promise.reject(),
    },
  });
  const visible = [
    { repositoryId: REPOSITORY.repositoryId, repoId: "example-owner/sample" },
  ];
  const controller = new AbortController();
  const first = await store.lister.list(
    REPOSITORY.repositoryId,
    controller.signal,
  );
  expect(first).toEqual({ read: 1, holdUntilAtMs: null });
  expect(httpCalls).toBe(1);
  expect(store.iconsFor(visible)).toEqual({ "example-owner/sample": SVG_URI });

  // Now the reserve is in force (remaining 900 <= reserve 1000).
  // Even after the base branch advances, repoIcon must make ZERO GitHub calls
  // and preserve the previously verified icon.
  currentSha = HUB_SHA;
  now += 60_000;
  const blocked = await store.lister.list(
    REPOSITORY.repositoryId,
    controller.signal,
  );
  expect(httpCalls).toBe(1);
  expect(blocked.read).toBe(0);
  expect(blocked.holdUntilAtMs).toBe(resetSec * 1_000);
  expect(store.iconsFor(visible)).toEqual({ "example-owner/sample": SVG_URI });
});

test("configured baseBranch reads .config/jig.yaml and custom icon from that merge target (#4129)", async () => {
  using reads = await openReads({ capacity: 6 });
  const { scope } = await openBindings();
  const harness = createHarness({ capacity: 6 });
  const customRepo = { ...REPOSITORY, baseBranch: "hub-1.0" } as const;
  const seen: Array<{ operation: string; variables: Record<string, unknown> }> =
    [];
  const customSvg =
    '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6"/></svg>';
  const reader = createGithubReader({
    governed: harness,
    key: TRACKER,
    scope,
    requestId: () => uniqueRequestId("base-branch"),
    forgeId: FORGE,
    repositories: [customRepo],
    async transport(request) {
      seen.push({ operation: request.operation, variables: request.variables });
      if (request.operation === "JigRepoIcon") {
        return success({
          repository: {
            databaseId: REPO_ID,
            nameWithOwner: "Example-Owner/Sample",
            owner: { databaseId: OWNER_ID },
            defaultBranchRef: { name: "main", target: { oid: BASE } },
            ref: { target: { oid: HUB_SHA } },
            config: {
              byteSize: 40,
              isBinary: false,
              isTruncated: false,
              text: "repository:\n  icon: brand/hub.svg\n",
            },
          },
        });
      }
      return success({
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "Example-Owner/Sample",
          owner: { databaseId: OWNER_ID },
          icon: {
            oid: BLOB_OID,
            byteSize: customSvg.length,
            isBinary: false,
            isTruncated: false,
            text: customSvg,
          },
        },
      });
    },
  });

  const result = await reader.repoIcon?.(customRepo.repositoryId);
  expect(result).toEqual({
    ok: true,
    value: {
      baseSha: HUB_SHA,
      icon: `data:image/svg+xml;base64,${Buffer.from(customSvg, "utf8").toString("base64")}`,
    },
  });
  expect(seen[0]?.variables.ref).toBe("refs/heads/hub-1.0");
  expect(seen[0]?.variables.config).toBe("refs/heads/hub-1.0:.config/jig.yaml");
  expect(seen[0]?.variables.p0).toBe("refs/heads/hub-1.0:favicon.svg");
  expect(seen[1]?.variables.path).toBe(`${HUB_SHA}:brand/hub.svg`);
  // Keep reads used so linter knows openReads was exercised.
  expect(reads.requests.length).toBe(0);
});

test("50 near-64KiB icons pass ViewerProtocol 4 MiB limit and icon budget never refuses a large page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = 4_000_000;
  const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"z".repeat(64_000)}--><rect width="1" height="1"/></svg>`;
  const bigUri = `data:image/svg+xml;base64,${Buffer.from(bigSvg, "utf8").toString("base64")}`;
  const repos = Array.from({ length: 50 }, (_, index) => ({
    repositoryId: String(3000 + index),
    repoId: `example/repo-${String(index).padStart(2, "0")}`,
  }));
  const allIcons = Object.fromEntries(
    repos.map(({ repoId }) => [repoId, bigUri]),
  );
  expect(Buffer.byteLength(JSON.stringify(allIcons), "utf8")).toBeGreaterThan(
    4_194_304,
  );
  const bounded = boundRepoIcons(allIcons);
  expect(
    Buffer.byteLength(JSON.stringify(bounded), "utf8"),
  ).toBeLessThanOrEqual(MAX_REPO_ICONS_BYTES);

  const feed = createRecoveredFeed({
    storage: hub.hub,
    repositories: repos,
    cursorKey: randomBytes(32),
    recoveryEpoch: 1,
    now: () => now,
    repoIcons: (visible) =>
      Object.fromEntries(
        visible.flatMap(({ repoId }) =>
          allIcons[repoId] ? [[repoId, allIcons[repoId]]] : [],
        ),
      ),
  });
  const browserAccess: ViewerAccess = {
    instanceId: "inst-1",
    principalId: "alice",
    principalKind: "human",
    audience: "browser",
    fleetScope: "none",
    grantRevision: 1,
    grantExpiresAtMs: now + 3_600_000,
    scopeDigest: `sha256:${"4".repeat(64)}`,
    capabilities: ["work.read"],
    repositories: repos.map(({ repoId }) => repoId),
    teamIds: [],
    visibleHostIds: [],
  };

  // Run through the real ViewerProtocol client with its 4,194,304-byte body limit.
  let seenAccept = "";
  const client = new ViewerProtocol(browser, async (wire, headers) => {
    seenAccept = headers.get("accept") ?? "";
    const req = JSON.parse(wire.body ?? "{}") as {
      id: string;
      payload: Parameters<typeof feed.snapshot>[0];
    };
    const found = feed.snapshot(req.payload, browserAccess, undefined, true);
    if (!found?.ok) throw new Error("snapshot failed");
    const envelope = {
      kind: "viewer.snapshot",
      v: 1,
      id: crypto.randomUUID(),
      replyTo: req.id,
      payload: {
        ...found.value,
        scopeDigest: browserAccess.scopeDigest,
        grantRevision: browserAccess.grantRevision,
        grantExpiresAtMs: browserAccess.grantExpiresAtMs,
        serverTimeMs: now,
      },
    };
    const serialized = JSON.stringify(envelope);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
      MAX_FEED_REPLY_BYTES,
    );
    return new Response(serialized, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const reply = await client.read(
    "viewer.snapshot",
    { views: ["work"] },
    ["work.read"],
    new AbortController().signal,
  );
  expect(seenAccept).toBe(VIEWER_ICONS_ACCEPT);
  const assembled = new SnapshotAssembly().add(reply.payload);
  expect(typeof assembled).toBe("object");
  if (typeof assembled === "string") throw new Error("expected committed view");
  expect(assembled.repoIcons?.size).toBeGreaterThan(0);
  expect(assembled.repoIcons?.size).toBeLessThan(50);

  // BatchAssembly also applies icons cleanly when delivered on a later batch part.
  const split = new BatchAssembly(assembled);
  const next = split.add({
    cursor: null,
    batchId: "a".repeat(32),
    batchPart: 1,
    batchTotal: 2,
    streamSeq: assembled.streamSeq + 1,
    grantRevision: browserAccess.grantRevision,
    grantExpiresAtMs: browserAccess.grantExpiresAtMs,
    scopeDigest: browserAccess.scopeDigest,
    serverTimeMs: now + 100,
    updates: [],
    removals: [],
  });
  expect(next).toEqual({ batchId: "a".repeat(32), partIndex: 2 });
  const committed = split.add({
    cursor: "cur-after-split",
    batchId: "a".repeat(32),
    batchPart: 2,
    batchTotal: 2,
    streamSeq: assembled.streamSeq + 2,
    grantRevision: browserAccess.grantRevision,
    grantExpiresAtMs: browserAccess.grantExpiresAtMs,
    scopeDigest: browserAccess.scopeDigest,
    serverTimeMs: now + 200,
    updates: [],
    removals: [],
    repoIcons: { "example/repo-00": SVG_URI },
  });
  if (!("rows" in committed)) throw new Error("expected committed batch");
  expect(committed.repoIcons?.get("example/repo-00")).toBe(SVG_URI);
});

test("HTTP Accept negotiation keeps older dashboards without repoIcons working while modern dashboards opt in", async () => {
  using scratch = enrollmentScratch();
  const icons: Record<string, string> = {
    [WIDGETS.repoId]: SVG_URI,
    "sample/secrets": SVG_URI,
  };
  const listeners = new Set<() => void>();
  await using hub = await openWork(scratch, {
    repoIcons: {
      iconsFor: (visible) =>
        Object.fromEntries(
          visible.flatMap(({ repoId }) =>
            icons[repoId] ? [[repoId, icons[repoId]]] : [],
          ),
        ),
      onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });

  // Older browser dashboard sending WORK_TIMING_ACCEPT receives no repoIcons.
  const oldSnap = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    { ...asAlice, Accept: WORK_TIMING_ACCEPT },
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(oldSnap.status).toBe(200);
  const oldSnapPayload =
    oldSnap.payload as unknown as ViewerSnapshotReply["payload"];
  expect("repoIcons" in oldSnapPayload).toBe(false);

  // Modern browser dashboard sending VIEWER_ICONS_ACCEPT receives only authorized repoIcons.
  const newSnap = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    { ...asAlice, Accept: VIEWER_ICONS_ACCEPT },
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(newSnap.status).toBe(200);
  const newSnapPayload =
    newSnap.payload as unknown as ViewerSnapshotReply["payload"];
  expect(newSnapPayload.repoIcons).toEqual({ [WIDGETS.repoId]: SVG_URI });
  expect("sample/secrets" in (newSnapPayload.repoIcons ?? {})).toBe(false);

  // Icon removal reaches modern dashboard, not older dashboard.
  delete icons[WIDGETS.repoId];
  for (const listener of listeners) listener();

  const oldChanges = await ask(
    hub,
    "feed",
    "/feed/changes",
    { ...asAlice, Accept: WORK_TIMING_ACCEPT },
    frame("viewer.changes", { cursor: oldSnapPayload.cursor }),
  );
  expect(oldChanges.status).toBe(200);
  expect("repoIcons" in oldChanges.payload).toBe(false);

  const newChanges = await ask(
    hub,
    "feed",
    "/feed/changes",
    { ...asAlice, Accept: VIEWER_ICONS_ACCEPT },
    frame("viewer.changes", { cursor: newSnapPayload.cursor }),
  );
  expect(newChanges.status).toBe(200);
  const newChangesPayload =
    newChanges.payload as unknown as ViewerBatchReply["payload"];
  expect(newChangesPayload.repoIcons).toEqual({});
});

test("when snapshot rows leave no icon headroom, page 1 omits icons instead of refusing and changes delivers them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = 4_500_000;
  const repos = [{ repositoryId: "4001", repoId: "example/heavy" }];
  const hugeRow = JSON.stringify({
    workId: "issue:gh:4001:1",
    repoId: "example/heavy",
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: now,
    title: "x".repeat(3_150_000),
  });
  const feed = createRecoveredFeed({
    storage: {
      ...hub.hub,
      snapshotPage: () => ({
        rows: [{ sort: "0", workId: "issue:gh:4001:1", body: hugeRow }],
        total: 1,
        position: hub.hub.feedPosition(now),
      }),
    },
    repositories: repos,
    cursorKey: randomBytes(32),
    recoveryEpoch: 1,
    now: () => now,
    repoIcons: () => ({ "example/heavy": SVG_URI }),
  });
  const access: ViewerAccess = {
    instanceId: "inst-1",
    principalId: "alice",
    principalKind: "human",
    audience: "browser",
    fleetScope: "none",
    grantRevision: 1,
    grantExpiresAtMs: now + 3_600_000,
    scopeDigest: `sha256:${"5".repeat(64)}`,
    capabilities: ["work.read"],
    repositories: ["example/heavy"],
    teamIds: [],
    visibleHostIds: [],
  };

  // Watermarked page 1 has > 3.1 MiB row body -> omits repoIcons rather than refusing.
  const page1 = feed.snapshot({ views: ["work"] }, access, now, true);
  expect(page1?.ok).toBe(true);
  if (!page1?.ok) throw new Error("expected page 1");
  expect(page1.value.repoIcons).toBeUndefined();

  // Next viewer.changes has no row deltas -> delivers the icon immediately.
  expect(
    feed.quietSince({ cursor: page1.value.cursor }, access, undefined, true),
  ).toBeUndefined();
  const next = feed.changes({ cursor: page1.value.cursor }, access, true);
  expect(next.ok).toBe(true);
  if (!next.ok) throw new Error("expected changes");
  expect(next.value.repoIcons).toEqual({ "example/heavy": SVG_URI });
});
