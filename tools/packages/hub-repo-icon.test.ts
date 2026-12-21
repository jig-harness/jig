import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  isPngBytes,
  isRepoIconDataUrl,
  isSvgBytes,
  MAX_REPO_ICON_BYTES,
  normalizeRepoIconPath,
} from "../../packages/protocol/src/repo-icon.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { BLOB_OPERATION } from "../../packages/hub/src/intake/github-repo-icon.ts";
import { createRepoIconStore } from "../../packages/hub/src/intake/repo-icons.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { BASE, OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import { openReads, REPOSITORY, success } from "./hub-read-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
const SVG_URI = `data:image/svg+xml;base64,${Buffer.from(SVG, "utf8").toString("base64")}`;
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");
const PNG_URI = `data:image/png;base64,${PNG_B64}`;
const BLOB_OID = "a".repeat(40);
const SECOND_SHA = "c".repeat(40);

function repoReply(fields: Record<string, unknown>, baseSha = BASE) {
  return success({
    repository: {
      databaseId: REPO_ID,
      nameWithOwner: "example-owner/sample",
      owner: { databaseId: OWNER_ID },
      defaultBranchRef: { name: "main", target: { oid: baseSha } },
      ref: null,
      ...fields,
    },
  });
}

test("portable icon validators accept bounded SVG/PNG and reject unsafe inputs", () => {
  expect(isSvgBytes(Buffer.from(SVG, "utf8"))).toBe(true);
  expect(
    isSvgBytes(Buffer.from(`<?xml version="1.0"?><!-- c --><svg/>`, "utf8")),
  ).toBe(true);
  expect(isSvgBytes(Buffer.from("<html><svg/></html>", "utf8"))).toBe(false);
  expect(isSvgBytes(Uint8Array.from([0x3c, 0x73, 0x76, 0x67, 0x00]))).toBe(
    false,
  );
  expect(isPngBytes(PNG_BYTES)).toBe(true);
  expect(isPngBytes(PNG_BYTES.slice(0, 8))).toBe(false);
  expect(isRepoIconDataUrl(SVG_URI)).toBe(true);
  expect(isRepoIconDataUrl(PNG_URI)).toBe(true);
  expect(isRepoIconDataUrl("https://example.com/favicon.svg")).toBe(false);
  expect(isRepoIconDataUrl("javascript:alert(1)")).toBe(false);
  expect(
    isRepoIconDataUrl(
      `data:image/png;base64,${Buffer.alloc(MAX_REPO_ICON_BYTES + 1).toString("base64")}`,
    ),
  ).toBe(false);
  expect(normalizeRepoIconPath("assets/brand/logo.svg")).toBe(
    "assets/brand/logo.svg",
  );
  expect(normalizeRepoIconPath("../secret.svg")).toBeNull();
  expect(normalizeRepoIconPath("/etc/passwd.svg")).toBeNull();
  expect(normalizeRepoIconPath("assets/logo.ico")).toBeNull();
});

test("reads conventional favicon.svg in one GraphQL call, including Jig's own favicon", async () => {
  const realFavicon = readFileSync(
    join(import.meta.dir, "../../favicon.svg"),
    "utf8",
  );
  using reads = await openReads({ capacity: 2 });
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: null,
      p0: {
        oid: BLOB_OID,
        byteSize: Buffer.byteLength(realFavicon, "utf8"),
        isBinary: false,
        isTruncated: false,
        text: realFavicon,
      },
    }),
  );
  const answer = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(answer?.ok).toBe(true);
  if (!answer?.ok) throw new Error("expected icon");
  expect(answer.value.baseSha).toBe(BASE);
  expect(answer.value.icon).toBe(
    `data:image/svg+xml;base64,${Buffer.from(realFavicon, "utf8").toString("base64")}`,
  );
  expect(reads.requests.map(({ operation }) => operation)).toEqual([
    "JigRepoIcon",
  ]);
});

test("falls back to apple-touch-icon.png via one governed git blob read", async () => {
  using reads = await openReads({ capacity: 4 });
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: null,
      p0: null,
      p1: null,
      p2: {
        oid: BLOB_OID,
        byteSize: PNG_BYTES.length,
        isBinary: true,
        isTruncated: false,
        text: null,
      },
    }),
  );
  reads.answer(BLOB_OPERATION, ({ variables }) => {
    expect(variables.oid).toBe(BLOB_OID);
    return success({
      encoding: "base64",
      content: `${PNG_B64.slice(0, 12)}\n${PNG_B64.slice(12)}\n`,
      size: PNG_BYTES.length,
    });
  });
  const answer = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(answer).toEqual({
    ok: true,
    value: { baseSha: BASE, icon: PNG_URI },
  });
  expect(reads.requests.map(({ operation }) => operation)).toEqual([
    "JigRepoIcon",
    BLOB_OPERATION,
  ]);
});

test("honors explicit repository.icon and refuses fallback when declared invalid or missing", async () => {
  using reads = await openReads({ capacity: 8 });
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: {
        byteSize: 40,
        isBinary: false,
        isTruncated: false,
        text: "repository:\n  icon: assets/brand/mark.svg\n",
      },
      p0: {
        oid: BLOB_OID,
        byteSize: SVG.length,
        isBinary: false,
        isTruncated: false,
        text: SVG,
      },
    }),
  );
  const customSvg =
    '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';
  reads.answer("JigRepoIconObject", ({ variables }) => {
    expect(variables.path).toBe("HEAD:assets/brand/mark.svg");
    return repoReply({
      icon: {
        oid: BLOB_OID,
        byteSize: customSvg.length,
        isBinary: false,
        isTruncated: false,
        text: customSvg,
      },
    });
  });
  const custom = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(custom).toEqual({
    ok: true,
    value: {
      baseSha: BASE,
      icon: `data:image/svg+xml;base64,${Buffer.from(customSvg, "utf8").toString("base64")}`,
    },
  });

  // Malformed explicit path must not fall back to conventional favicon.svg.
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: {
        byteSize: 40,
        isBinary: false,
        isTruncated: false,
        text: "repository:\n  icon: ../outside.svg\n",
      },
      p0: {
        oid: BLOB_OID,
        byteSize: SVG.length,
        isBinary: false,
        isTruncated: false,
        text: SVG,
      },
    }),
  );
  const bad = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(bad).toEqual({ ok: true, value: { baseSha: BASE, icon: null } });
});

test("rejects oversized blobs, symlink text blobs, and foreign repository IDs", async () => {
  using reads = await openReads({ capacity: 6 });
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: null,
      p0: {
        oid: BLOB_OID,
        byteSize: MAX_REPO_ICON_BYTES + 1,
        isBinary: false,
        isTruncated: false,
        text: SVG,
      },
      p1: {
        oid: BLOB_OID,
        byteSize: 16,
        isBinary: false,
        isTruncated: false,
        text: "../other/icon.svg",
      },
    }),
  );
  expect(await reads.github.repoIcon?.(REPOSITORY.repositoryId)).toEqual({
    ok: true,
    value: { baseSha: BASE, icon: null },
  });

  reads.answer("JigRepoIcon", () =>
    success({
      repository: {
        databaseId: REPO_ID + 999,
        nameWithOwner: "example-owner/sample",
        owner: { databaseId: OWNER_ID },
        p0: {
          oid: BLOB_OID,
          byteSize: SVG.length,
          isBinary: false,
          isTruncated: false,
          text: SVG,
        },
      },
    }),
  );
  const foreign = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(foreign?.ok).toBe(false);
});

test("RepoIconStore caches by baseSha, refreshes on base move, preserves prior icon on error, and notifies feed", async () => {
  let now = 1_000_000;
  let knownSha = BASE;
  let iconToReturn: string | null = SVG_URI;
  let shouldFail = false;
  let calls = 0;
  const changes: number[] = [];

  const store = createRepoIconStore({
    repositories: [REPOSITORY],
    nowMs: () => now,
    reader: {
      knownBase: () => ({ baseBranch: "main", baseSha: knownSha }),
      async repoIcon() {
        calls += 1;
        if (shouldFail) {
          return {
            ok: false,
            failure: { code: "quota-wait", holdUntilAtMs: now + 60_000 },
          };
        }
        return { ok: true, value: { baseSha: knownSha, icon: iconToReturn } };
      },
    },
  });
  store.onChange(() => changes.push(now));

  const visible = [
    { repositoryId: REPOSITORY.repositoryId, repoId: "example-owner/sample" },
  ];
  const controller = new AbortController();

  expect(
    await store.lister.list(REPOSITORY.repositoryId, controller.signal),
  ).toEqual({ read: 1, holdUntilAtMs: null });
  expect(calls).toBe(1);
  expect(changes).toEqual([1_000_000]);
  expect(store.iconsFor(visible)).toEqual({
    "example-owner/sample": SVG_URI,
  });

  // Unchanged baseSha within refresh window makes zero calls.
  now += 60_000;
  expect(
    await store.lister.list(REPOSITORY.repositoryId, controller.signal),
  ).toEqual({ read: 0, holdUntilAtMs: null });
  expect(calls).toBe(1);

  // Base move triggers re-read; transient failure keeps prior verified icon.
  knownSha = SECOND_SHA;
  shouldFail = true;
  expect(
    await store.lister.list(REPOSITORY.repositoryId, controller.signal),
  ).toEqual({ read: 0, holdUntilAtMs: now + 60_000 });
  expect(calls).toBe(2);
  expect(store.iconsFor(visible)).toEqual({
    "example-owner/sample": SVG_URI,
  });

  // Recovery updates icon and fires onChange.
  shouldFail = false;
  iconToReturn = PNG_URI;
  now += 60_000;
  expect(
    await store.lister.list(REPOSITORY.repositoryId, controller.signal),
  ).toEqual({ read: 1, holdUntilAtMs: null });
  expect(calls).toBe(3);
  expect(changes).toEqual([1_000_000, 1_120_000]);
  expect(store.iconsFor(visible)).toEqual({
    "example-owner/sample": PNG_URI,
  });
});

test("viewer feed delivers scoped repoIcons to browser viewers only and pushes updates via viewer.changes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  let now = 2_000_000;
  let currentIcons: Record<string, string> = {};
  const repos = [
    { repositoryId: "1001", repoId: "example/public" },
    { repositoryId: "1002", repoId: "example/secret" },
  ];
  const feed = createRecoveredFeed({
    storage: hub.hub,
    repositories: repos,
    cursorKey: randomBytes(32),
    recoveryEpoch: 1,
    now: () => now,
    repoIcons: (visible) =>
      Object.fromEntries(
        visible.flatMap(({ repoId }) =>
          currentIcons[repoId] ? [[repoId, currentIcons[repoId]]] : [],
        ),
      ),
  });
  const access = (audience: ViewerAccess["audience"]): ViewerAccess => ({
    instanceId: "inst-1",
    principalId: "alice",
    principalKind: "human",
    audience,
    fleetScope: "none",
    grantRevision: 1,
    grantExpiresAtMs: now + 3_600_000,
    scopeDigest: `sha256:${"1".repeat(64)}`,
    capabilities: ["work.read"],
    repositories: ["example/public"],
    teamIds: [],
    visibleHostIds: [],
  });

  // Initial snapshot before icons arrive has no repoIcons.
  const first = feed.snapshot({ views: ["work"] }, access("browser"));
  expect(first?.ok).toBe(true);
  if (!first?.ok) throw new Error("snapshot failed");
  expect(first.value.repoIcons).toBeUndefined();
  expect(
    feed.quietSince({ cursor: first.value.cursor }, access("browser")),
  ).toBeDefined();

  // Icon loads for both public and secret repos; browser sees only public.
  currentIcons = {
    "example/public": SVG_URI,
    "example/secret": PNG_URI,
  };
  expect(
    feed.quietSince({ cursor: first.value.cursor }, access("browser")),
  ).toBeUndefined();
  now += 500;
  const batch = feed.changes({ cursor: first.value.cursor }, access("browser"));
  expect(batch.ok).toBe(true);
  if (!batch.ok) throw new Error("changes failed");
  expect(batch.value.repoIcons).toEqual({ "example/public": SVG_URI });
  expect(batch.value.cursor).not.toBeNull();

  // Next poll is quiet with no repeated icon bytes.
  const quiet = feed.changes(
    { cursor: batch.value.cursor ?? "" },
    access("browser"),
  );
  expect(quiet.ok).toBe(true);
  if (!quiet.ok) throw new Error("quiet poll failed");
  expect(quiet.value.repoIcons).toBeUndefined();

  // CLI viewer never receives repoIcons even when populated.
  const cliSnap = feed.snapshot({ views: ["work"] }, access("cli"));
  expect(cliSnap?.ok).toBe(true);
  if (!cliSnap?.ok) throw new Error("cli snapshot failed");
  expect(cliSnap.value.repoIcons).toBeUndefined();

  // Removing an icon pushes an empty repoIcons map so Relay falls back.
  currentIcons = {};
  now += 500;
  const cleared = feed.changes(
    { cursor: quiet.value.cursor ?? "" },
    access("browser"),
  );
  expect(cleared.ok).toBe(true);
  if (!cleared.ok) throw new Error("clear failed");
  expect(cleared.value.repoIcons).toEqual({});
});
