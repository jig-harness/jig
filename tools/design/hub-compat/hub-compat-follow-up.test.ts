import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { verifyAgainstProtectedBase } from "./base-guard.ts";
import { checkHubCompatibility } from "./check.ts";
import { collectKnownHeadersFromRoot } from "./headers.ts";
import { recordReleaseSnapshot } from "./record.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import type { ContractSnapshot, JsonSchema, RouteSnapshot } from "./types.ts";
import { activeSnapshots, validateSnapshot } from "./window.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const GIT = requireUnshimmedGit();

function makeSingleRouteSnap(
  schema: JsonSchema,
  direction: "machine-to-hub" | "hub-to-machine",
  id = "hub-v0.500.0",
): ContractSnapshot {
  const nullSchema: JsonSchema = { type: "null" };
  return {
    schemaVersion: 1,
    id,
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-01",
    gates: { capabilities: [], headers: [], versions: { "x.call": [1] } },
    definitions: {},
    routes: {
      "x.call@v1": {
        name: "x.call",
        version: 1,
        audiences: ["host"],
        endpoints: [
          {
            method: "POST",
            path: "/v1/x",
            listener: "host",
            direction: "client-to-hub",
          },
        ],
        request: {
          kind: "x.call",
          schema: direction === "machine-to-hub" ? schema : nullSchema,
        },
        replies: [
          {
            kind: "x.call",
            schema: direction === "hub-to-machine" ? schema : nullSchema,
          },
        ],
        deliveries: [],
      },
    },
  };
}

function prepareDetachedCheckout(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-wt-"));
  const add = spawnSync(
    GIT,
    ["-C", REPO_ROOT, "worktree", "add", "--detach", dir, "HEAD"],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (add.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${add.stderr}`);
  }
  const srcNodeModules = join(REPO_ROOT, "node_modules");
  const dstNodeModules = join(dir, "node_modules");
  if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
    symlinkSync(srcNodeModules, dstNodeModules, "dir");
  }
  const srcGen = join(REPO_ROOT, "packages", "protocol", "generated");
  const dstGen = join(dir, "packages", "protocol", "generated");
  if (existsSync(srcGen) && !existsSync(dstGen)) {
    cpSync(srcGen, dstGen, { recursive: true });
  }
  return {
    dir,
    cleanup: () => {
      spawnSync(GIT, ["-C", REPO_ROOT, "worktree", "remove", "--force", dir], {
        encoding: "utf8",
        timeout: 60_000,
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function snapshotWithoutReviewLogins(
  id: string,
  kind: "baseline" | "release",
  releasedAt: string,
): ContractSnapshot {
  const base = structuredClone(
    extractCurrentSnapshot({
      id,
      kind,
      commit: "a".repeat(40),
      releasedAt,
    }),
  ) as {
    gates: {
      headers: string[];
      capabilities: string[];
      versions: Record<string, number[]>;
    };
    definitions: Record<string, Record<string, unknown>>;
  } & ContractSnapshot;
  const reply = base.definitions["viewer.schema.json#/$defs/viewerHelloReply"];
  const payload =
    reply && typeof reply.properties === "object" && reply.properties !== null
      ? (reply.properties as Record<string, Record<string, unknown>>).payload
      : undefined;
  if (
    payload &&
    typeof payload.properties === "object" &&
    payload.properties !== null
  ) {
    delete (payload.properties as Record<string, unknown>).reviewLogins;
  }
  base.gates.headers = base.gates.headers.filter(
    (h) => h !== "x-jig-review-logins",
  );
  return base;
}

// --- LVifz: empty/tampered/dropped stored copies must fail closed ---

test("LVifz: validateSnapshot rejects empty routes and unresolved $ref definitions", () => {
  const emptyRoutes = {
    schemaVersion: 1,
    id: "empty-routes",
    kind: "baseline",
    commit: "5".repeat(40),
    releasedAt: "2026-12-31",
    gates: { capabilities: [], headers: [], versions: {} },
    definitions: {},
    routes: {},
  };
  const r1 = validateSnapshot(emptyRoutes, "empty-routes.json");
  expect(r1.error).toContain("routes");

  const danglingRef = {
    schemaVersion: 1,
    id: "dangling-ref",
    kind: "baseline",
    commit: "5".repeat(40),
    releasedAt: "2026-12-31",
    gates: { capabilities: [], headers: [], versions: { "host.hello": [1] } },
    definitions: {},
    routes: {
      "host.hello@v1": {
        name: "host.hello",
        version: 1,
        audiences: ["host"],
        endpoints: [
          {
            method: "POST",
            path: "/v1/hello",
            listener: "host",
            direction: "client-to-hub",
          },
        ],
        request: {
          kind: "host.hello",
          schema: { $ref: "identity.schema.json#/$defs/hostHelloRequest" },
        },
        replies: [],
        deliveries: [],
      },
    },
  };
  const r2 = validateSnapshot(danglingRef, "dangling-ref.json");
  expect(r2.error).toContain("identity.schema.json#/$defs/hostHelloRequest");
});

test("LVifz: candidate PR cannot drop, weaken, or forge stored copies relative to the protected base", () => {
  const wt = prepareDetachedCheckout();
  try {
    const releasesDir = join(
      wt.dir,
      "packages",
      "protocol",
      "compatibility",
      "releases",
    );
    const baselinePath = join(releasesDir, "baseline-5f77882da9.json");
    const originalText = readFileSync(baselinePath, "utf8");
    const original = JSON.parse(originalText) as ContractSnapshot & {
      routes: Record<string, RouteSnapshot>;
    };

    // 1. Tampering with an active base copy by dropping one historical route fails.
    const weakened = structuredClone(original);
    delete weakened.routes["host.hello@v1"];
    writeFileSync(baselinePath, JSON.stringify(weakened));
    const tamperReport = checkHubCompatibility(wt.dir, {
      today: Temporal.PlainDate.from("2027-01-02"),
      baseRef: "HEAD",
    });
    expect(tamperReport.failures.length).toBeGreaterThan(0);
    expect(
      tamperReport.snapshotErrors.some((e) => e.includes("5f77882da9")),
    ).toBe(true);

    // Restore original baseline.
    writeFileSync(baselinePath, originalText);

    // 2. Adding a forged release copy whose content disagrees with its recorded commit fails.
    const forged = extractCurrentSnapshot({
      id: "hub-v0.500.0",
      kind: "release",
      commit: spawnSync(GIT, ["-C", wt.dir, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).stdout.trim(),
      releasedAt: "2027-01-02",
    });
    const forgedCopy = structuredClone(forged) as ContractSnapshot & {
      routes: Record<string, RouteSnapshot>;
    };
    delete forgedCopy.routes["host.hello@v1"];
    const forgedPath = join(releasesDir, "hub-v0.500.0.json");
    writeFileSync(forgedPath, JSON.stringify(forgedCopy));
    const forgedReport = checkHubCompatibility(wt.dir, {
      today: Temporal.PlainDate.from("2027-01-02"),
      baseRef: "HEAD",
    });
    expect(forgedReport.failures.length).toBeGreaterThan(0);
    expect(
      forgedReport.snapshotErrors.some((e) => e.includes("hub-v0.500.0")),
    ).toBe(true);
    rmSync(forgedPath);

    // 3. Deleting the active baseline without any published release replacing it fails.
    rmSync(baselinePath);
    const deletedReport = checkHubCompatibility(wt.dir, {
      today: Temporal.PlainDate.from("2027-01-02"),
      baseRef: "HEAD",
    });
    expect(deletedReport.failures.length).toBeGreaterThan(0);
    writeFileSync(baselinePath, originalText);

    // 4. Unreleased (untagged) or backdated release copy cannot be added or supersede the baseline (LWtfe).
    const unreleased = recordReleaseSnapshot(wt.dir, {
      id: "hub-v0.500.0",
      kind: "release",
      releasedAt: "2027-01-02",
      commit: "HEAD",
      outDir: releasesDir,
    });
    const unreleasedReport = checkHubCompatibility(wt.dir, {
      today: Temporal.PlainDate.from("2027-01-02"),
      baseRef: "HEAD",
    });
    expect(unreleasedReport.failures.length).toBeGreaterThan(0);
    expect(unreleasedReport.snapshotErrors.some((e) => e.includes("tag"))).toBe(
      true,
    );
    rmSync(unreleased.path);

    // 5. Control: untouched baseline passes against base HEAD.
    const cleanReport = checkHubCompatibility(wt.dir, {
      today: Temporal.PlainDate.from("2027-01-02"),
      baseRef: "HEAD",
    });
    expect(cleanReport.failures).toEqual([]);
  } finally {
    wt.cleanup();
  }
}, 30_000);

test("LWtfe & LWtfi: base-guard binds new releases to git tags/dates and fails closed when git ls-tree fails", () => {
  const repo = mkdtempSync(join(tmpdir(), "jig-hub-compat-base-guard-"));
  const git = (args: string[], env: Record<string, string> = {}) => {
    const res = spawnSync(GIT, ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
    return res.stdout.trim();
  };
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    const baseDir = join(
      repo,
      "packages",
      "protocol",
      "compatibility",
      "releases",
    );
    mkdirSync(baseDir, { recursive: true });
    const baseSnap: ContractSnapshot = {
      ...makeSingleRouteSnap({ type: "string" }, "machine-to-hub", "base-0"),
      kind: "baseline",
      releasedAt: "2026-12-31",
    };
    writeFileSync(
      join(baseDir, "baseline-base-0.json"),
      JSON.stringify(baseSnap),
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"], {
      GIT_AUTHOR_DATE: "2027-01-01T12:00:00Z",
      GIT_COMMITTER_DATE: "2027-01-01T12:00:00Z",
    });
    const baseSha = git(["rev-parse", "HEAD"]);
    git(["tag", "-a", "hub-v0.500.0", "-m", "release"], {
      GIT_COMMITTER_DATE: "2027-01-05T12:00:00Z",
    });

    const today = Temporal.PlainDate.from("2027-01-10");
    const makeRel = (id: string, releasedAt: string): ContractSnapshot => ({
      ...baseSnap,
      id,
      kind: "release",
      commit: baseSha,
      releasedAt,
    });
    const fakeExtract = (
      _root: string,
      _rev: string,
      meta: {
        id: string;
        kind: "baseline" | "release";
        commit: string;
        releasedAt: string;
      },
    ): ContractSnapshot => ({
      ...baseSnap,
      id: meta.id,
      kind: meta.kind,
      commit: meta.commit,
      releasedAt: meta.releasedAt,
    });

    // 1. Tagged release with matching annotated tag date passes (and may replace baseline).
    const valid = verifyAgainstProtectedBase(
      repo,
      [makeRel("hub-v0.500.0", "2027-01-05")],
      today,
      { baseRef: baseSha, extractCommit: fakeExtract },
    );
    expect(valid.errors).toEqual([]);

    // 2. Backdated release whose date disagrees with the tag fails.
    const backdated = verifyAgainstProtectedBase(
      repo,
      [baseSnap, makeRel("hub-v0.500.0", "2026-10-01")],
      today,
      { baseRef: baseSha, extractCommit: fakeExtract },
    );
    expect(backdated.errors.length).toBeGreaterThan(0);

    // 3. Untagged release id fails.
    const untagged = verifyAgainstProtectedBase(
      repo,
      [baseSnap, makeRel("hub-v0.501.0", "2027-01-05")],
      today,
      { baseRef: baseSha, extractCommit: fakeExtract },
    );
    expect(untagged.errors.some((e) => e.includes("tag"))).toBe(true);

    // 3b (LW4xk): non-hub product tag (e.g. plugin tag v0.442.6) is refused even if annotated.
    git(["tag", "-a", "v0.442.6", "-m", "plugin release"], {
      GIT_COMMITTER_DATE: "2027-01-05T12:00:00Z",
    });
    const pluginTag = verifyAgainstProtectedBase(
      repo,
      [baseSnap, makeRel("v0.442.6", "2027-01-05")],
      today,
      { baseRef: baseSha, extractCommit: fakeExtract },
    );
    expect(pluginTag.errors.some((e) => e.includes("hub-v"))).toBe(true);

    // 3c (LW4xi): lightweight hub-v* tag without an authoritative tagger date is refused.
    git(["tag", "hub-v0.502.0"]);
    const lightweightTag = verifyAgainstProtectedBase(
      repo,
      [baseSnap, makeRel("hub-v0.502.0", "2027-01-05")],
      today,
      { baseRef: baseSha, extractCommit: fakeExtract },
    );
    expect(lightweightTag.errors.some((e) => e.includes("annotated"))).toBe(
      true,
    );

    // 4. LWtfi: corrupted tree object makes git ls-tree fail closed instead of treating base as empty.
    const treeSha = git(["rev-parse", `${baseSha}^{tree}`]);
    const objPath = join(
      repo,
      ".git",
      "objects",
      treeSha.slice(0, 2),
      treeSha.slice(2),
    );
    rmSync(objPath, { force: true });
    const corrupt = verifyAgainstProtectedBase(repo, [baseSnap], today, {
      baseRef: baseSha,
      extractCommit: fakeExtract,
    });
    expect(corrupt.errors.some((e) => e.includes("ls-tree"))).toBe(true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// --- LVigG: future-dated releases must not prematurely supersede the baseline ---

test("LVigG: future-dated releases do not drop the baseline and are excluded until releasedAt", () => {
  const baseline = makeSingleRouteSnap(
    { type: "string" },
    "machine-to-hub",
    "5f77882da9",
  );
  const baselineCopy: ContractSnapshot = {
    ...baseline,
    kind: "baseline",
    releasedAt: "2026-12-31",
  };
  const futureRelease: ContractSnapshot = {
    ...baseline,
    id: "hub-v0.501.0",
    kind: "release",
    releasedAt: "2027-02-01",
  };
  const publishedRelease: ContractSnapshot = {
    ...baseline,
    id: "hub-v0.500.0",
    kind: "release",
    releasedAt: "2027-01-05",
  };

  // Before futureRelease's date, baseline stays active and futureRelease is excluded.
  expect(
    activeSnapshots(
      [baselineCopy, futureRelease],
      Temporal.PlainDate.from("2027-01-10"),
    ).map((s) => s.id),
  ).toEqual(["5f77882da9"]);

  // Beside an already-published release, the future release is still excluded.
  expect(
    activeSnapshots(
      [baselineCopy, publishedRelease, futureRelease],
      Temporal.PlainDate.from("2027-01-10"),
    ).map((s) => s.id),
  ).toEqual(["hub-v0.500.0"]);

  // On its actual release date (age 0), futureRelease supersedes baseline and becomes active.
  expect(
    activeSnapshots(
      [baselineCopy, futureRelease],
      Temporal.PlainDate.from("2027-02-01"),
    ).map((s) => s.id),
  ).toEqual(["hub-v0.501.0"]);

  // End-to-end: future release alongside baseline does NOT let undeclared reviewLogins pass.
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-future-"));
  try {
    const compatDir = join(dir, "compat");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify({ version: 1, additions: [] }),
    );
    const oldBaseline = snapshotWithoutReviewLogins(
      "base-0",
      "baseline",
      "2026-12-31",
    );
    const upcoming = extractCurrentSnapshot({
      id: "hub-v0.501.0",
      kind: "release",
      commit: "b".repeat(40),
      releasedAt: "2027-02-01",
    });
    writeFileSync(
      join(releasesDir, "baseline-base-0.json"),
      JSON.stringify(oldBaseline),
    );
    writeFileSync(
      join(releasesDir, "hub-v0.501.0.json"),
      JSON.stringify(upcoming),
    );
    const report = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-10"),
    });
    expect(report.comparedReleases).toEqual(["base-0"]);
    expect(report.skippedReleases).toContain("hub-v0.501.0");
    expect(
      report.findings.some((f) => f.path === "$.payload.reviewLogins"),
    ).toBe(true);

    // End-to-end: ONLY a future-dated release (no baseline, no published release) fails closed.
    rmSync(join(releasesDir, "baseline-base-0.json"));
    const onlyFuture = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-10"),
    });
    expect(onlyFuture.failures.length).toBeGreaterThan(0);
    expect(
      onlyFuture.snapshotErrors.some((e) => e.toLowerCase().includes("future")),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- LVigL / LW4xl / LW4xn: header collector collects every static x-jig-* literal across clients, ignores comments, and refuses dynamic parts ---

test("LVigL & LW4xl & LW4xn: collectKnownHeadersFromRoot scans all clients for static x-jig-* literals, ignores comments, and refuses dynamic header construction", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-lvigl-"));
  try {
    mkdirSync(join(dir, "packages", "protocol", "src"), { recursive: true });
    mkdirSync(join(dir, "packages", "hub", "src", "server"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "harness", "src", "hub"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "dispatcher", "src", "host"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "integration", "src"), {
      recursive: true,
    });

    writeFileSync(
      join(dir, "packages", "protocol", "src", "opt-in.ts"),
      [
        '// Comment mentioning "x-jig-comment-line"',
        '/* Block comment mentioning "x-jig-comment-block" */',
        'export const REAL_OPT_HEADER = "x-jig-real-opt";',
        'export const CONST_OPT_HEADER = "x-jig-const-opt" as const;',
        "export const TEMPLATE_OPT_HEADER = `x-jig-static-template`;",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "packages", "hub", "src", "server", "dispatch.ts"),
      'export function read(h: Headers) { return h.get("x-jig-from-dispatch") === "1"; }\n',
    );
    writeFileSync(
      join(dir, "packages", "harness", "src", "hub", "client.ts"),
      'export const c = { "x-jig-from-harness": "1" };\n',
    );
    writeFileSync(
      join(dir, "packages", "dispatcher", "src", "host", "hub.ts"),
      [
        'const optIn = "x-jig-local-var-set";',
        "const optInAlias = optIn;",
        'const computedKey = "x-jig-local-var-obj";',
        "export function send(h: Headers) {",
        '  h.set("x-jig-from-dispatcher-set", "1");',
        '  h.set(optInAlias, "1");',
        '  return { "x-jig-from-dispatcher-obj": "1", [computedKey]: "1" };',
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "packages", "integration", "src", "hub-transport.ts"),
      'export const hdrs = { "x-jig-from-integration": "1" };\n',
    );

    const headers = collectKnownHeadersFromRoot(dir);
    expect(headers).toContain("x-jig-real-opt");
    expect(headers).toContain("x-jig-const-opt");
    expect(headers).toContain("x-jig-static-template");
    expect(headers).toContain("x-jig-from-dispatch");
    expect(headers).toContain("x-jig-from-harness");
    expect(headers).toContain("x-jig-from-dispatcher-set");
    expect(headers).toContain("x-jig-from-dispatcher-obj");
    expect(headers).toContain("x-jig-local-var-set");
    expect(headers).toContain("x-jig-local-var-obj");
    expect(headers).toContain("x-jig-from-integration");

    // Comments are never AST literals and must not be collected.
    expect(headers).not.toContain("x-jig-comment-line");
    expect(headers).not.toContain("x-jig-comment-block");

    // Dynamic header built from parts ("x-jig-" + suffix) is refused with its file and line.
    const dynPath = join(dir, "packages", "integration", "src", "dynamic.ts");
    writeFileSync(
      dynPath,
      'export function mk(s: string) {\n  return "x-jig-" + s;\n}\n',
    );
    expect(() => collectKnownHeadersFromRoot(dir)).toThrow(/dynamic\.ts:2:/);

    // Dynamic template literal (`x-jig-${suffix}`) is refused with its file and line.
    writeFileSync(
      dynPath,
      [
        "export function mk(s: string) {",
        `  return \`x-jig-\${s}\`;`,
        "}",
        "",
      ].join("\n"),
    );
    expect(() => collectKnownHeadersFromRoot(dir)).toThrow(/dynamic\.ts:2:/);

    // Standalone prefix literal ("x-jig-") used to assemble headers indirectly is also refused.
    writeFileSync(
      dynPath,
      'const PREFIX = "x-jig-";\nexport function mk(s: string) { return PREFIX + s; }\n',
    );
    expect(() => collectKnownHeadersFromRoot(dir)).toThrow(/dynamic\.ts:1:/);
    rmSync(dynPath);

    // Removing dispatcher or integration source directories fails closed.
    rmSync(join(dir, "packages", "integration", "src"), {
      recursive: true,
      force: true,
    });
    expect(() => collectKnownHeadersFromRoot(dir)).toThrow(/integration/i);

    mkdirSync(join(dir, "packages", "integration", "src"), { recursive: true });
    rmSync(join(dir, "packages", "dispatcher", "src"), {
      recursive: true,
      force: true,
    });
    expect(() => collectKnownHeadersFromRoot(dir)).toThrow(/dispatcher/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- LVigI: --root must extract the contract from the requested checkout ---

test("LVigI: check.ts --root extracts the contract from the target checkout rather than mixing checkouts", () => {
  // 1. A root containing compatibility files but no protocol sources fails instead of using REPO_ROOT's contract.
  const fakeRoot = mkdtempSync(join(tmpdir(), "jig-hub-compat-fake-root-"));
  try {
    mkdirSync(
      join(fakeRoot, "packages", "protocol", "compatibility", "releases"),
      { recursive: true },
    );
    cpSync(
      join(
        REPO_ROOT,
        "packages",
        "protocol",
        "compatibility",
        "releases",
        "baseline-5f77882da9.json",
      ),
      join(
        fakeRoot,
        "packages",
        "protocol",
        "compatibility",
        "releases",
        "baseline-5f77882da9.json",
      ),
    );
    cpSync(
      join(
        REPO_ROOT,
        "packages",
        "protocol",
        "compatibility",
        "declared-additions.json",
      ),
      join(
        fakeRoot,
        "packages",
        "protocol",
        "compatibility",
        "declared-additions.json",
      ),
    );
    expect(() =>
      checkHubCompatibility(fakeRoot, {
        today: Temporal.PlainDate.from("2027-01-02"),
      }),
    ).toThrow();
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }

  // 2. On a real second checkout with a breaking protocol edit, running check.ts --root <other>
  // from REPO_ROOT catches the breaking edit in <other> instead of passing against REPO_ROOT.
  const wt = prepareDetachedCheckout();
  try {
    const optInPath = join(
      wt.dir,
      "packages",
      "protocol",
      "src",
      "contract",
      "opt-in.ts",
    );
    const optInSrc = readFileSync(optInPath, "utf8");
    // Remove REVIEW_LOGINS_HEADER from the alternate checkout so its declared-additions.json gate fails.
    writeFileSync(
      optInPath,
      optInSrc.replace(
        'export const REVIEW_LOGINS_HEADER = "x-jig-review-logins";',
        'export const REVIEW_LOGINS_HEADER = "x-jig-renamed-in-other-root";',
      ),
    );
    const script = join(REPO_ROOT, "tools", "design", "hub-compat", "check.ts");
    const run = Bun.spawnSync(
      [process.execPath, script, "--root", wt.dir, "--date", "2027-01-02"],
      { cwd: REPO_ROOT },
    );
    expectSpawnExit(run, 1, "check.ts --root catches alternate checkout break");
    expect(run.stderr.toString()).toContain("x-jig-review-logins");
  } finally {
    wt.cleanup();
  }
}, 30_000);
