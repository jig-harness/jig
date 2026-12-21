import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cacheStateOf,
  ensureQuintEvaluator,
  type EvaluatorSpec,
  evaluatorArchiveUrl,
  type FetchTransport,
  loadEvaluatorPin,
  PIN_PATH,
  quintHomeDir,
  supportedTriple,
} from "./fetch-quint-evaluator.ts";
import { sha256 } from "./hub-models/catalog-ops.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeTarGz(files: Record<string, string>): Uint8Array {
  const stage = tempDir("jig-quint-tar-");
  const archive = join(stage, "archive.tar.gz");
  const src = join(stage, "src");
  mkdirSync(src, { recursive: true });
  const names: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const file = join(src, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
    names.push(name);
  }
  const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", src, ...names]);
  expectSpawnExit(tar, 0, "create test tar.gz");
  return new Uint8Array(readFileSync(archive));
}

function makeSpecialTarGz(
  kind: "traversal" | "symlink" | "hardlink",
): Uint8Array {
  const stage = tempDir(`jig-quint-${kind}-`);
  const archive = join(stage, "bad.tar.gz");
  if (kind === "traversal") {
    const parent = join(stage, "parent");
    const inner = join(parent, "inner");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(parent, "escape"), "bad\n");
    const tar = Bun.spawnSync([
      "tar",
      "-P",
      "-czf",
      archive,
      "-C",
      inner,
      "../escape",
    ]);
    expectSpawnExit(tar, 0, "create traversal tar.gz");
    return new Uint8Array(readFileSync(archive));
  }
  const src = join(stage, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "target"), "#!/bin/sh\necho linked\n");
  chmodSync(join(src, "target"), 0o755);
  if (kind === "symlink") symlinkSync("target", join(src, "quint_evaluator"));
  else linkSync(join(src, "target"), join(src, "quint_evaluator"));
  const tar = Bun.spawnSync([
    "tar",
    "-czf",
    archive,
    "-C",
    src,
    "target",
    "quint_evaluator",
  ]);
  expectSpawnExit(tar, 0, `create ${kind} tar.gz`);
  return new Uint8Array(readFileSync(archive));
}

const GOOD_BINARY = "#!/bin/sh\necho fresh\n";
const GOOD_ARCHIVE = makeTarGz({ quint_evaluator: GOOD_BINARY });
const SPEC: EvaluatorSpec = {
  version: "v0.8.0",
  triple: "x86_64-unknown-linux-gnu",
  archiveSha256: sha256(GOOD_ARCHIVE),
  binarySha256: sha256(GOOD_BINARY),
};

test("evaluatorArchiveUrl builds the direct GitHub release download URL", () => {
  expect(evaluatorArchiveUrl(SPEC)).toBe(
    "https://github.com/quint-co/quint/releases/download/evaluator/v0.8.0/quint_evaluator-x86_64-unknown-linux-gnu.tar.gz",
  );
  expect(supportedTriple("linux", "x64").ok).toBe(true);
  expect(supportedTriple("win32", "x64").ok).toBe(false);
  expect(cacheStateOf({ QUINT_CACHE_HIT: "true" })).toBe("hit");
  expect(cacheStateOf({ QUINT_CACHE_HIT: "false" })).toBe("miss");
  expect(cacheStateOf({ GITHUB_ACTIONS: "true" })).toBe("miss");
  expect(cacheStateOf({})).toBe("unknown");
});

test("warm cache verifies digest and reuses the evaluator with zero fetches", async () => {
  const quintHome = tempDir("jig-quint-warm-");
  const evalDir = join(quintHome, "rust-evaluator-v0.8.0");
  mkdirSync(evalDir, { recursive: true });
  const binary = join(evalDir, "quint_evaluator");
  writeFileSync(binary, GOOD_BINARY);
  chmodSync(binary, 0o755);
  const summary = join(tempDir("jig-quint-summary-"), "summary.md");
  const seen: string[] = [];
  const transport: FetchTransport = async (url) => {
    seen.push(url);
    return new Response("unexpected", { status: 500 });
  };

  const outcome = await ensureQuintEvaluator({
    spec: SPEC,
    env: {
      QUINT_HOME: quintHome,
      QUINT_CACHE_HIT: "true",
      GITHUB_STEP_SUMMARY: summary,
    },
    transport,
  });

  expect(outcome.ok).toBe(true);
  if (outcome.ok) {
    expect(outcome.value.fetched).toBe(false);
    expect(outcome.value.fetches).toBe(0);
    expect(outcome.value.cacheState).toBe("hit");
    expect(outcome.value.executablePath).toBe(binary);
  }
  expect(seen).toEqual([]);
  expect(readFileSync(summary, "utf8")).toContain("fetches: 0");
  expect(readFileSync(summary, "utf8")).toContain("hit");
});

test("cold cache fetches over an approved redirect, prunes retired dirs, verifies digests, and reuses on second call", async () => {
  const quintHome = tempDir("jig-quint-cold-");
  mkdirSync(join(quintHome, "rust-evaluator-v0.7.0"), { recursive: true });
  mkdirSync(join(quintHome, "apalache-dist-0.61.0"), { recursive: true });
  mkdirSync(join(quintHome, "apalache-dist-0.62.4"), { recursive: true });
  const summary = join(tempDir("jig-quint-summary-"), "summary.md");
  const seen: string[] = [];
  const cdnUrl =
    "https://release-assets.githubusercontent.com/assets/evaluator.tar.gz";

  const transport: FetchTransport = async (url) => {
    seen.push(url);
    if (url === evaluatorArchiveUrl(SPEC))
      return new Response(null, { status: 302, headers: { location: cdnUrl } });
    if (url === cdnUrl) return new Response(GOOD_ARCHIVE, { status: 200 });
    return new Response("not found", { status: 404 });
  };

  const first = await ensureQuintEvaluator({
    spec: SPEC,
    apalacheVersion: "0.62.4",
    env: {
      QUINT_HOME: quintHome,
      QUINT_CACHE_HIT: "false",
      GITHUB_STEP_SUMMARY: summary,
    },
    transport,
  });

  expect(first.ok).toBe(true);
  if (first.ok) {
    expect(first.value.fetched).toBe(true);
    expect(first.value.fetches).toBe(1);
    const stat = statSync(first.value.executablePath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o111).toBeGreaterThan(0);
    expect(readFileSync(first.value.executablePath, "utf8")).toBe(GOOD_BINARY);
  }
  expect(seen).toEqual([evaluatorArchiveUrl(SPEC), cdnUrl]);
  expect(existsSync(join(quintHome, "rust-evaluator-v0.7.0"))).toBe(false);
  expect(existsSync(join(quintHome, "apalache-dist-0.61.0"))).toBe(false);
  expect(existsSync(join(quintHome, "apalache-dist-0.62.4"))).toBe(true);
  expect(readFileSync(summary, "utf8")).toContain("fetches: 1");

  seen.length = 0;
  const second = await ensureQuintEvaluator({
    spec: SPEC,
    apalacheVersion: "0.62.4",
    env: { QUINT_HOME: quintHome, QUINT_CACHE_HIT: "true" },
    transport,
  });
  expect(second.ok).toBe(true);
  if (second.ok) {
    expect(second.value.fetched).toBe(false);
    expect(second.value.fetches).toBe(0);
  }
  expect(seen).toEqual([]);
});

test("tampered cached binary is replaced by a fresh verified download and symlinked evaluator dir fails loudly", async () => {
  const quintHome = tempDir("jig-quint-tampered-");
  const evalDir = join(quintHome, "rust-evaluator-v0.8.0");
  mkdirSync(evalDir, { recursive: true });
  const binary = join(evalDir, "quint_evaluator");
  writeFileSync(binary, "#!/bin/sh\necho tampered\n");
  chmodSync(binary, 0o755);

  const replaced = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: quintHome },
    transport: async () => new Response(GOOD_ARCHIVE, { status: 200 }),
  });
  expect(replaced.ok).toBe(true);
  if (replaced.ok) expect(replaced.value.fetches).toBe(1);
  expect(readFileSync(binary, "utf8")).toBe(GOOD_BINARY);

  const symHome = tempDir("jig-quint-symdir-");
  const outside = tempDir("jig-quint-outside-");
  symlinkSync(outside, join(symHome, "rust-evaluator-v0.8.0"));
  const refused = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: symHome },
    transport: async () => new Response(GOOD_ARCHIVE, { status: 200 }),
  });
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.failure.reason).toContain("real directory");
});

test("redirects to HTTP or unapproved HTTPS origins are refused before the second hop is requested", async () => {
  const badTargets = [
    ["http downgrade", "http://github.com/quint-co/quint/evil.tar.gz", "HTTPS"],
    [
      "unapproved host",
      "https://evil.example.com/quint_evaluator.tar.gz",
      "unapproved download host",
    ],
  ] as const;
  for (const [label, location, expected] of badTargets) {
    const quintHome = tempDir("jig-quint-redir-");
    const seen: string[] = [];
    const transport: FetchTransport = async (url) => {
      seen.push(url);
      return new Response(null, { status: 302, headers: { location } });
    };
    const outcome = await ensureQuintEvaluator({
      spec: SPEC,
      env: { QUINT_HOME: quintHome },
      transport,
    });
    expect(outcome.ok, label).toBe(false);
    if (!outcome.ok) expect(outcome.failure.reason, label).toContain(expected);
    expect(seen, label).toEqual([evaluatorArchiveUrl(SPEC)]);
  }
});

test("HTTP errors, oversized responses, digest mismatches, and unsafe archives fail loudly and record failure summary", async () => {
  const summary = join(tempDir("jig-quint-fail-summary-"), "summary.md");
  const quintHome = tempDir("jig-quint-http-fail-");
  const httpFail = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: quintHome, GITHUB_STEP_SUMMARY: summary },
    transport: async () => new Response("rate limited", { status: 403 }),
  });
  expect(httpFail.ok).toBe(false);
  if (!httpFail.ok) expect(httpFail.failure.reason).toContain("403");
  expect(readFileSync(summary, "utf8")).toContain("fetch failed");

  const oversized = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: tempDir("jig-quint-big-") },
    maxArchiveBytes: 16,
    transport: async () => new Response(GOOD_ARCHIVE, { status: 200 }),
  });
  expect(oversized.ok).toBe(false);
  if (!oversized.ok) expect(oversized.failure.reason).toContain("byte limit");

  const wrongArchive = makeTarGz({
    quint_evaluator: "#!/bin/sh\necho wrong\n",
  });
  const digestFail = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: tempDir("jig-quint-digest-") },
    transport: async () => new Response(wrongArchive, { status: 200 }),
  });
  expect(digestFail.ok).toBe(false);
  if (!digestFail.ok) expect(digestFail.failure.reason).toContain("SHA-256");

  const unsafeCases: [string, Uint8Array, string][] = [
    ["corrupt gzip", new TextEncoder().encode("not a tarball"), "tar"],
    [
      "missing executable",
      makeTarGz({ something_else: "hello\n" }),
      "expected exactly 1 quint_evaluator",
    ],
    ["path traversal", makeSpecialTarGz("traversal"), "unsafe"],
    ["symlink entry", makeSpecialTarGz("symlink"), "non-regular"],
    ["hardlink entry", makeSpecialTarGz("hardlink"), "non-regular"],
  ];
  for (const [label, bytes, expectedError] of unsafeCases) {
    const dir = tempDir("jig-quint-unsafe-");
    const outcome = await ensureQuintEvaluator({
      spec: { ...SPEC, archiveSha256: sha256(bytes) },
      env: { QUINT_HOME: dir },
      transport: async () => new Response(bytes, { status: 200 }),
    });
    expect(outcome.ok, label).toBe(false);
    if (!outcome.ok)
      expect(outcome.failure.reason.toLowerCase(), label).toContain(
        expectedError.toLowerCase(),
      );
    expect(
      existsSync(join(dir, "rust-evaluator-v0.8.0", "quint_evaluator")),
      label,
    ).toBe(false);
  }
});

test("loadEvaluatorPin validates SemVer pins and --github-outputs emits workflow outputs", () => {
  const repoRoot = join(import.meta.dir, "../..");
  const livePin = loadEvaluatorPin(repoRoot);
  expect(livePin.ok).toBe(true);
  if (livePin.ok) {
    expect(livePin.value.quint).toBe("0.35.0");
    expect(livePin.value.apalache).toBe("0.62.4");
    expect(livePin.value.evaluator).toBe("v0.8.0");
  }

  const fixture = tempDir("jig-quint-pin-");
  const baseIndex = JSON.parse(
    readFileSync(join(repoRoot, "formal/hub/index.json"), "utf8"),
  );
  const basePin = JSON.parse(readFileSync(join(repoRoot, PIN_PATH), "utf8"));
  mkdirSync(join(fixture, "formal/hub"), { recursive: true });

  // Valid SemVer pre-release with hyphens is accepted.
  const rcIndex = {
    ...baseIndex,
    tools: { ...baseIndex.tools, quint: "1.2.3-rc-1", apalache: "0.62.4-rc-1" },
  };
  writeFileSync(
    join(fixture, "formal/hub/index.json"),
    JSON.stringify(rcIndex),
  );
  writeFileSync(
    join(fixture, PIN_PATH),
    JSON.stringify({ ...basePin, quint: "1.2.3-rc-1" }),
  );
  expect(loadEvaluatorPin(fixture).ok).toBe(true);

  // Invalid 4-segment version and range strings are rejected.
  for (const bad of ["1.2.3.4", "^0.35.0"]) {
    writeFileSync(
      join(fixture, "formal/hub/index.json"),
      JSON.stringify({
        ...baseIndex,
        tools: { ...baseIndex.tools, quint: bad },
      }),
    );
    writeFileSync(
      join(fixture, PIN_PATH),
      JSON.stringify({ ...basePin, quint: bad }),
    );
    const parsed = loadEvaluatorPin(fixture);
    expect(parsed.ok, bad).toBe(false);
  }

  // CLI --github-outputs writes quint, apalache, evaluator without touching npm or GitHub.
  const outFile = join(tempDir("jig-quint-out-"), "github_output");
  const script = join(import.meta.dir, "fetch-quint-evaluator.ts");
  const run = Bun.spawnSync(["bun", script, "--github-outputs", repoRoot], {
    env: { ...process.env, GITHUB_OUTPUT: outFile },
  });
  expectSpawnExit(run, 0, "--github-outputs CLI");
  const outText = readFileSync(outFile, "utf8");
  expect(outText).toContain("quint=0.35.0\n");
  expect(outText).toContain("apalache=0.62.4\n");
  expect(outText).toContain("evaluator=v0.8.0\n");

  const emptyRoot = tempDir("jig-quint-empty-root-");
  const missing = Bun.spawnSync(["bun", script, emptyRoot]);
  expectSpawnExit(missing, 2, "missing index CLI");
  expect(quintHomeDir({ QUINT_HOME: emptyRoot })).toBe(emptyRoot);
});

test("CLI verifies warm cache locally without network when binary matches pinned digest", () => {
  const triple = supportedTriple();
  if (!triple.ok) return;
  const repoRoot = join(import.meta.dir, "../..");
  const fixture = tempDir("jig-quint-cli-root-");
  mkdirSync(join(fixture, "formal/hub"), { recursive: true });
  writeFileSync(
    join(fixture, "formal/hub/index.json"),
    readFileSync(join(repoRoot, "formal/hub/index.json"), "utf8"),
  );
  const basePin = JSON.parse(readFileSync(join(repoRoot, PIN_PATH), "utf8"));
  const patchedPin = {
    ...basePin,
    targets: {
      ...basePin.targets,
      [triple.value]: {
        archiveSha256: SPEC.archiveSha256,
        binarySha256: SPEC.binarySha256,
      },
    },
  };
  writeFileSync(join(fixture, PIN_PATH), JSON.stringify(patchedPin));

  const quintHome = tempDir("jig-quint-cli-home-");
  const evalDir = join(quintHome, "rust-evaluator-v0.8.0");
  mkdirSync(evalDir, { recursive: true });
  const binary = join(evalDir, "quint_evaluator");
  writeFileSync(binary, GOOD_BINARY);
  chmodSync(binary, 0o755);

  const script = join(import.meta.dir, "fetch-quint-evaluator.ts");
  const warm = Bun.spawnSync(["bun", script, fixture], {
    env: { ...process.env, QUINT_HOME: quintHome, QUINT_CACHE_HIT: "true" },
  });
  expectSpawnExit(warm, 0, "warm cache CLI");
  expect(new TextDecoder().decode(warm.stdout)).toContain("fetches=0");
});
