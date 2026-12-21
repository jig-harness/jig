import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { expect, test } from "bun:test";
import {
  isPngBytes,
  isRepoIconDataUrl,
  isSvgBytes,
  MAX_REPO_ICON_BYTES,
  normalizeRepoIconPath,
} from "../../packages/protocol/src/repo-icon.ts";
import { boundRepoIcons } from "../../packages/hub/src/adapters/viewer/icon-budget.ts";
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
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaEj4DwADRAHgtDe/gwAAAABJRU5ErkJggg==";
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_B64, "base64"));
const TRUNCATED_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
]);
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
  expect(isPngBytes(TRUNCATED_PNG)).toBe(false);
  expect(isSvgBytes(Buffer.from("<svg><unclosed></svg>", "utf8"))).toBe(false);
  expect(
    isSvgBytes(Buffer.from("<svg><script>alert(1)</script></svg>", "utf8")),
  ).toBe(false);
  expect(isSvgBytes(Buffer.from('<svg onload="alert(1)"/>', "utf8"))).toBe(
    false,
  );
  expect(
    isSvgBytes(
      Buffer.from("<svg><foreignObject><div/></foreignObject></svg>", "utf8"),
    ),
  ).toBe(false);
  expect(
    isSvgBytes(
      Buffer.from(
        '<svg><image href="https://evil.example/a.png"/></svg>',
        "utf8",
      ),
    ),
  ).toBe(false);
  expect(
    isSvgBytes(
      Buffer.from(
        '<svg><image href="&#104;ttps://evil.example/a.png"/></svg>',
        "utf8",
      ),
    ),
  ).toBe(false);
  expect(
    isSvgBytes(
      Buffer.from(
        "<svg><style>@import url(https://evil.example/a.css);</style></svg>",
        "utf8",
      ),
    ),
  ).toBe(false);
  expect(
    isSvgBytes(
      Buffer.from(
        '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg/>',
        "utf8",
      ),
    ),
  ).toBe(false);
  expect(
    isSvgBytes(
      Buffer.from(
        '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg/>',
        "utf8",
      ),
    ),
  ).toBe(false);
  expect(isRepoIconDataUrl(SVG_URI)).toBe(true);
  expect(isRepoIconDataUrl(PNG_URI)).toBe(true);
  expect(
    isRepoIconDataUrl(
      `data:image/png;base64,${Buffer.from(TRUNCATED_PNG).toString("base64")}`,
    ),
  ).toBe(false);
  expect(
    isRepoIconDataUrl(
      `data:image/svg+xml;base64,${Buffer.from("<svg><script>x</script></svg>", "utf8").toString("base64")}`,
    ),
  ).toBe(false);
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

test("an icon that is slow to check or to draw is refused, and masks of ordinary size are not", () => {
  const svg = (body: string) =>
    isSvgBytes(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`),
    );
  const nested = (tag: string, attribute: string) =>
    Array.from(
      { length: 6 },
      (_, level) =>
        `<${tag} id="n${level + 1}">${`<rect ${attribute}="url(#n${level})"/>`.repeat(8)}</${tag}>`,
    ).join("");
  // Each level draws the one before again, which hangs a browser's page.
  expect(svg('<g id="a"/><use href="#a"/>')).toBe(false);
  expect(svg('<marker id="a"/><path marker-mid="url(#a)"/>')).toBe(false);
  expect(svg(nested("mask", "mask"))).toBe(false);
  expect(svg(nested("clipPath", "clip-path"))).toBe(false);
  expect(svg(nested("pattern", "fill"))).toBe(false);
  expect(
    svg(
      '<mask id="m"><rect fill="#fff"/></mask><g mask="url(#m)"><path d="M0 0"/></g>',
    ),
  ).toBe(true);
  expect(svg("<style>.a{fill:url( '#g' )}</style><g/>")).toBe(true);
  // A filter's steps can keep the page from being drawn at all.
  expect(svg('<filter id="f"><feGaussianBlur/></filter>')).toBe(false);
  expect(svg('<g filter="blur(99px)"/>')).toBe(false);
  expect(svg('<g style="filter: blur(99px)"/>')).toBe(false);
  expect(svg('<g><set attributeName="filter" to="blur(9px)"/></g>')).toBe(
    false,
  );
  // An escape spells the same address in another way.
  expect(
    svg("<style>a{fill:u\\72l(\\68ttp:\\2f\\2f evil.example)}</style>"),
  ).toBe(false);
  const startMs = performance.now();
  expect(svg(`<style>${"url(".repeat(16_000)}</style>`)).toBe(false);
  expect(performance.now() - startMs).toBeLessThan(200);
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
    expect(variables.path).toBe(`${BASE}:assets/brand/mark.svg`);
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

test("malformed, truncated, or binary .config/jig.yaml fails closed without falling back to favicon.svg", async () => {
  using reads = await openReads({ capacity: 10 });
  const fallbackBlob = {
    oid: BLOB_OID,
    byteSize: SVG.length,
    isBinary: false,
    isTruncated: false,
    text: SVG,
  };
  for (const badConfig of [
    {
      byteSize: 32,
      isBinary: false,
      isTruncated: false,
      text: "repository: [\n",
    },
    { byteSize: 32, isBinary: true, isTruncated: false, text: null },
    { byteSize: 32, isBinary: false, isTruncated: true, text: "repository:\n" },
    { byteSize: 12, isBinary: false, isTruncated: false, text: "not-a-map\n" },
  ]) {
    reads.answer("JigRepoIcon", () =>
      repoReply({ config: badConfig, p0: fallbackBlob }),
    );
    expect(await reads.github.repoIcon?.(REPOSITORY.repositoryId)).toEqual({
      ok: true,
      value: { baseSha: BASE, icon: null },
    });
  }
  // Empty YAML file still allows conventional scan.
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: {
        byteSize: 10,
        isBinary: false,
        isTruncated: false,
        text: "# empty\n",
      },
      p0: fallbackBlob,
    }),
  );
  expect(await reads.github.repoIcon?.(REPOSITORY.repositoryId)).toEqual({
    ok: true,
    value: { baseSha: BASE, icon: SVG_URI },
  });
});

test("a PNG of more pixels than an icon needs is refused, and so is the 501st icon of a reply", () => {
  const sized = (width: number, height: number) => {
    const bytes = Buffer.from(PNG_BYTES);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    return isPngBytes(bytes);
  };
  expect(sized(2048, 2048)).toBe(true);
  expect(sized(20_000, 20_000)).toBe(false);
  const many = Object.fromEntries(
    Array.from({ length: 501 }, (_, index) => [`example/r${index}`, SVG_URI]),
  );
  expect(Object.keys(boundRepoIcons(many))).toHaveLength(500);
});

test("a .config/jig.yaml nested too deep for the parser shows no icon and is read once", async () => {
  using reads = await openReads({ capacity: 4 });
  reads.answer("JigRepoIcon", () =>
    repoReply({
      config: {
        byteSize: 40_000,
        isBinary: false,
        isTruncated: false,
        text: "[".repeat(20_000) + "]".repeat(20_000),
      },
    }),
  );
  expect(await reads.github.repoIcon?.(REPOSITORY.repositoryId)).toEqual({
    ok: true,
    value: { baseSha: BASE, icon: null },
  });
});

test("field errors other than NOT_FOUND and unavailable base fail as incomplete reads", async () => {
  using reads = await openReads({ capacity: 8 });
  const fallbackBlob = {
    oid: BLOB_OID,
    byteSize: SVG.length,
    isBinary: false,
    isTruncated: false,
    text: SVG,
  };
  // Transient error on config must not bypass override and fall back.
  reads.answer("JigRepoIcon", () => ({
    kind: "success",
    value: {
      data: {
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "example-owner/sample",
          owner: { databaseId: OWNER_ID },
          defaultBranchRef: { name: "main", target: { oid: BASE } },
          ref: null,
          config: null,
          p0: fallbackBlob,
        },
      },
      errors: [{ path: ["repository", "config"], type: "INTERNAL" }],
    },
  }));
  const configErr = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(configErr?.ok).toBe(false);

  // Transient error on p0 must not select p1 or clear an existing icon.
  reads.answer("JigRepoIcon", () => ({
    kind: "success",
    value: {
      data: {
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "example-owner/sample",
          owner: { databaseId: OWNER_ID },
          defaultBranchRef: { name: "main", target: { oid: BASE } },
          ref: null,
          config: null,
          p0: null,
          p1: fallbackBlob,
        },
      },
      errors: [{ path: ["repository", "p0"], type: "SERVICE_UNAVAILABLE" }],
    },
  }));
  const pathErr = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(pathErr?.ok).toBe(false);

  // NOT_FOUND on config/p0 is allowed and lets p1 match.
  reads.answer("JigRepoIcon", () => ({
    kind: "success",
    value: {
      data: {
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "example-owner/sample",
          owner: { databaseId: OWNER_ID },
          defaultBranchRef: { name: "main", target: { oid: BASE } },
          ref: null,
          config: null,
          p0: null,
          p1: fallbackBlob,
        },
      },
      errors: [
        { path: ["repository", "config"], type: "NOT_FOUND" },
        { path: ["repository", "p0"], type: "NOT_FOUND" },
      ],
    },
  }));
  expect(await reads.github.repoIcon?.(REPOSITORY.repositoryId)).toEqual({
    ok: true,
    value: { baseSha: BASE, icon: SVG_URI },
  });

  // Unavailable baseRef fails as incomplete instead of caching baseSha: null.
  reads.answer("JigRepoIcon", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        nameWithOwner: "example-owner/sample",
        owner: { databaseId: OWNER_ID },
        defaultBranchRef: null,
        ref: null,
        config: null,
        p0: fallbackBlob,
      },
    }),
  );
  const noBase = await reads.github.repoIcon?.(REPOSITORY.repositoryId);
  expect(noBase?.ok).toBe(false);
});

test("RepoIconStore keeps cached icon forever for unchanged baseSha and backs off failed reads without a loop", async () => {
  let now = 5_000_000;
  let knownSha = BASE;
  let shouldFail = false;
  let calls = 0;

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
            failure: { code: "incomplete-read", holdUntilAtMs: null },
          };
        }
        return { ok: true, value: { baseSha: knownSha, icon: SVG_URI } };
      },
    },
  });
  const visible = [
    { repositoryId: REPOSITORY.repositoryId, repoId: "example-owner/sample" },
  ];
  const controller = new AbortController();

  await store.lister.list(REPOSITORY.repositoryId, controller.signal);
  expect(calls).toBe(1);

  // Even 3 hours later, unchanged baseSha makes zero reads.
  now += 3 * 3_600_000;
  expect(
    await store.lister.list(REPOSITORY.repositoryId, controller.signal),
  ).toEqual({ read: 0, holdUntilAtMs: null });
  expect(calls).toBe(1);

  // Base moves and read fails without holdUntilAtMs: preserves old icon and backs off.
  knownSha = SECOND_SHA;
  shouldFail = true;
  const failed = await store.lister.list(
    REPOSITORY.repositoryId,
    controller.signal,
  );
  expect(failed.read).toBe(0);
  expect(failed.holdUntilAtMs).not.toBeNull();
  expect((failed.holdUntilAtMs ?? 0) > now).toBe(true);
  expect(calls).toBe(2);
  expect(store.iconsFor(visible)).toEqual({ "example-owner/sample": SVG_URI });

  // Immediate re-invocation does not loop against GitHub.
  now += 60_000;
  const backedOff = await store.lister.list(
    REPOSITORY.repositoryId,
    controller.signal,
  );
  expect(backedOff.read).toBe(0);
  expect(calls).toBe(2);
});

test("viewer feed bounds total repoIcons payload size with 50 near-64KiB icons and never refuses a page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = 3_000_000;
  const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(60_000)}--><rect width="1" height="1"/></svg>`;
  const bigUri = `data:image/svg+xml;base64,${Buffer.from(bigSvg, "utf8").toString("base64")}`;
  const repos = Array.from({ length: 50 }, (_, index) => ({
    repositoryId: String(2000 + index),
    repoId: `example/repo-${String(index).padStart(2, "0")}`,
  }));
  const allIcons = Object.fromEntries(
    repos.map(({ repoId }) => [repoId, bigUri]),
  );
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
    scopeDigest: `sha256:${"2".repeat(64)}`,
    capabilities: ["work.read"],
    repositories: repos.map(({ repoId }) => repoId),
    teamIds: [],
    visibleHostIds: [],
  };

  const snap = feed.snapshot({ views: ["work"] }, browserAccess);
  expect(snap?.ok).toBe(true);
  if (!snap?.ok) throw new Error("snapshot failed");
  const snapBytes = Buffer.byteLength(JSON.stringify(snap.value), "utf8");
  // A phone with a slow connection has five seconds for this page.
  expect(snapBytes).toBeLessThan(140_000);
  const includedCount = Object.keys(snap.value.repoIcons ?? {}).length;
  expect(includedCount).toBeGreaterThan(0);
  expect(includedCount).toBeLessThan(50);

  // The first change brings the ones that the page had no room for.
  const change = feed.changes({ cursor: snap.value.cursor }, browserAccess);
  if (!change.ok) throw new Error("changes failed");
  expect(Object.keys(change.value.repoIcons ?? {}).length).toBeGreaterThan(
    includedCount,
  );
  expect(JSON.stringify(change.value).length).toBeLessThan(270_000);

  // An older dashboard that did not opt in receives no repoIcons at all.
  const olderSnap = feed.snapshot(
    { views: ["work"] },
    browserAccess,
    undefined,
    false,
  );
  expect(olderSnap?.ok).toBe(true);
  if (!olderSnap?.ok) throw new Error("older snapshot failed");
  expect(olderSnap.value.repoIcons).toBeUndefined();
});
