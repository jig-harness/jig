import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ensureQuintEvaluator,
  type EvaluatorSpec,
  evaluatorArchiveUrl,
  quintHomeDir,
} from "./fetch-quint-evaluator.ts";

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

function makeTraversalTarGz(): Uint8Array {
  const stage = tempDir("jig-quint-traversal-");
  const archive = join(stage, "bad.tar.gz");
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

const SPEC: EvaluatorSpec = {
  version: "v0.8.0",
  triple: "x86_64-unknown-linux-gnu",
  archive: ".tar.gz",
  executable: "quint_evaluator",
};

let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let handler: (req: Request, url: URL) => Response;

beforeAll(() => {
  handler = () => new Response("not configured", { status: 500 });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(url.pathname);
      return handler(req, url);
    },
  });
});

afterAll(() => {
  server.stop(true);
});

afterEach(() => {
  requests = [];
});

test("evaluatorArchiveUrl builds the direct GitHub release download URL", () => {
  expect(evaluatorArchiveUrl(SPEC)).toBe(
    "https://github.com/quint-co/quint/releases/download/evaluator/v0.8.0/quint_evaluator-x86_64-unknown-linux-gnu.tar.gz",
  );
});

test("warm cache reuses the existing evaluator with zero fetches and records the summary", async () => {
  const quintHome = tempDir("jig-quint-warm-");
  const evalDir = join(quintHome, "rust-evaluator-v0.8.0");
  mkdirSync(evalDir, { recursive: true });
  const binary = join(evalDir, "quint_evaluator");
  writeFileSync(binary, "#!/bin/sh\necho cached\n");
  chmodSync(binary, 0o755);
  const summary = join(tempDir("jig-quint-summary-"), "summary.md");

  const outcome = await ensureQuintEvaluator({
    spec: SPEC,
    env: {
      QUINT_HOME: quintHome,
      QUINT_CACHE_HIT: "true",
      GITHUB_STEP_SUMMARY: summary,
    },
    releaseBaseUrl: server.url.origin,
    allowHttp: true,
  });

  expect(outcome.ok).toBe(true);
  if (outcome.ok) {
    expect(outcome.value.fetched).toBe(false);
    expect(outcome.value.fetches).toBe(0);
    expect(outcome.value.executablePath).toBe(binary);
  }
  expect(requests).toEqual([]);
  expect(readFileSync(summary, "utf8")).toContain("fetches: 0");
  expect(readFileSync(summary, "utf8")).toContain("hit");
});

test("cold cache fetches over a redirect, installs the executable, and subsequent calls reuse it", async () => {
  const quintHome = tempDir("jig-quint-cold-");
  const payload = makeTarGz({ quint_evaluator: "#!/bin/sh\necho fresh\n" });
  const summary = join(tempDir("jig-quint-summary-"), "summary.md");

  handler = (_req, url) => {
    if (
      url.pathname ===
      "/evaluator/v0.8.0/quint_evaluator-x86_64-unknown-linux-gnu.tar.gz"
    ) {
      return new Response(null, {
        status: 302,
        headers: { location: `${server.url.origin}/cdn/evaluator.tar.gz` },
      });
    }
    if (url.pathname === "/cdn/evaluator.tar.gz") {
      return new Response(payload, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const first = await ensureQuintEvaluator({
    spec: SPEC,
    env: {
      QUINT_HOME: quintHome,
      QUINT_CACHE_HIT: "false",
      GITHUB_STEP_SUMMARY: summary,
    },
    releaseBaseUrl: server.url.origin,
    allowHttp: true,
  });

  expect(first.ok).toBe(true);
  if (first.ok) {
    expect(first.value.fetched).toBe(true);
    expect(first.value.fetches).toBe(1);
    const stat = statSync(first.value.executablePath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o111).toBeGreaterThan(0);
    expect(readFileSync(first.value.executablePath, "utf8")).toContain("fresh");
  }
  expect(requests).toEqual([
    "/evaluator/v0.8.0/quint_evaluator-x86_64-unknown-linux-gnu.tar.gz",
    "/cdn/evaluator.tar.gz",
  ]);
  expect(readFileSync(summary, "utf8")).toContain("fetches: 1");

  requests = [];
  const second = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: quintHome, QUINT_CACHE_HIT: "true" },
    releaseBaseUrl: server.url.origin,
    allowHttp: true,
  });
  expect(second.ok).toBe(true);
  if (second.ok) {
    expect(second.value.fetched).toBe(false);
    expect(second.value.fetches).toBe(0);
  }
  expect(requests).toEqual([]);
});

test("cold cache fails loudly on HTTP errors and leaves no binary behind", async () => {
  const quintHome = tempDir("jig-quint-http-fail-");
  handler = () => new Response("rate limited", { status: 403 });

  const outcome = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: quintHome },
    releaseBaseUrl: server.url.origin,
    allowHttp: true,
  });

  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.failure.reason).toContain("403");
  expect(
    existsSync(join(quintHome, "rust-evaluator-v0.8.0", "quint_evaluator")),
  ).toBe(false);
});

test("non-HTTPS URLs are refused when allowHttp is false", async () => {
  const quintHome = tempDir("jig-quint-https-only-");

  const outcome = await ensureQuintEvaluator({
    spec: SPEC,
    env: { QUINT_HOME: quintHome },
    releaseBaseUrl: server.url.origin,
    allowHttp: false,
  });

  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.failure.reason).toContain("HTTPS");
  expect(requests).toEqual([]);
});

test("corrupt archives, missing binaries, and path-traversal archives fail loudly without installing", async () => {
  const cases: [string, Uint8Array, string][] = [
    ["corrupt gzip", new TextEncoder().encode("not a tarball"), "tar"],
    [
      "missing executable",
      makeTarGz({ something_else: "hello\n" }),
      "quint_evaluator",
    ],
    ["path traversal", makeTraversalTarGz(), "unsafe"],
  ];
  for (const [label, bytes, expectedError] of cases) {
    const quintHome = tempDir("jig-quint-bad-archive-");
    handler = () => new Response(bytes, { status: 200 });
    const outcome = await ensureQuintEvaluator({
      spec: SPEC,
      env: { QUINT_HOME: quintHome },
      releaseBaseUrl: server.url.origin,
      allowHttp: true,
    });
    expect(outcome.ok, label).toBe(false);
    if (!outcome.ok)
      expect(outcome.failure.reason.toLowerCase(), label).toContain(
        expectedError.toLowerCase(),
      );
    expect(
      existsSync(join(quintHome, "rust-evaluator-v0.8.0", "quint_evaluator")),
      label,
    ).toBe(false);
  }
});

test("CLI exits 0 with fetches=0 on warm cache and exits non-zero when the index is missing", () => {
  const quintHome = tempDir("jig-quint-cli-");
  const evalDir = join(quintHome, "rust-evaluator-v0.8.0");
  mkdirSync(evalDir, { recursive: true });
  const binary = join(evalDir, "quint_evaluator");
  writeFileSync(binary, "#!/bin/sh\necho ok\n");
  chmodSync(binary, 0o755);

  const script = join(import.meta.dir, "fetch-quint-evaluator.ts");
  const warm = Bun.spawnSync(["bun", script], {
    env: { ...process.env, QUINT_HOME: quintHome, QUINT_CACHE_HIT: "true" },
  });
  expectSpawnExit(warm, 0, "warm cache CLI");
  expect(new TextDecoder().decode(warm.stdout)).toContain("fetches=0");

  const emptyRoot = tempDir("jig-quint-empty-root-");
  const missing = Bun.spawnSync(["bun", script, emptyRoot], {
    env: { ...process.env, QUINT_HOME: quintHome },
  });
  expectSpawnExit(missing, 2, "missing index CLI");
  expect(new TextDecoder().decode(missing.stderr)).toContain(
    "formal/hub/index.json",
  );

  expect(quintHomeDir({ QUINT_HOME: quintHome })).toBe(quintHome);
});
