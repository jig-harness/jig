import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { repoFiles } from "../lib/files.ts";
import {
  countTestFiles,
  FILES_PER_SHARD,
  FULL_SHARDS,
  fullMatrix,
  runsWholeSuite,
} from "./area-validation.ts";
import {
  catalogProblems,
  narrowedFiles,
  planChange,
  validDocument,
} from "./change-areas.ts";
import { fileReader } from "./test-reach.ts";

const root = resolve(import.meta.dir, "..");
const jig = validDocument(root);
const tracked = repoFiles(root);
const read = fileReader(root);

// What a pull request into hub-1.0 narrows.
const HUB_NARROWED = new Set([
  "bun.lock",
  ".config/change-areas.yaml",
  "scripts/gates.ts",
  "packages/README.md",
]);

const planOf = (files: string[], narrowed?: ReadonlySet<string>) =>
  planChange(files, jig, tracked, read, narrowed);

test("the whole suite takes its full number of test legs", () => {
  const legs = fullMatrix().include.filter((leg) => leg.part === "tests");
  expect(legs).toHaveLength(FULL_SHARDS);
  expect(legs.map((leg) => leg.shard)).toEqual(
    Array.from({ length: FULL_SHARDS }, (_, i) => `${i + 1}/${FULL_SHARDS}`),
  );
});

test("on Jig's catalog a narrowed lockfile or catalog change runs what it reaches, not the whole suite", () => {
  for (const file of ["bun.lock", ".config/change-areas.yaml"]) {
    expect(runsWholeSuite(planOf([file]).matrix), file).toBe(true);
    const narrowed = planOf([file], HUB_NARROWED);
    expect(runsWholeSuite(narrowed.matrix), file).toBe(false);
    expect(narrowed.validation.profiles, file).not.toContain("deep");
    // No deepest-profile area is selected, nor what only it implies.
    expect(narrowed.areas, file).not.toContain("toolchain");
    expect(narrowed.areas, file).not.toContain("drive-pr");
    // What the file itself seeds is still reported.
    expect(narrowed.seedAreas, file).toContain("toolchain");
  }
  // The lockfile still runs the suites whose areas hold it.
  const lock = planOf(["bun.lock"], HUB_NARROWED);
  expect(lock.areas).toContain("formal-proofs");
  expect(
    lock.matrix.include.some((leg) => leg.paths?.includes("./tools/formal/")),
  ).toBe(true);
});

test("on Jig's catalog the gate runner, narrowed, runs its own area's tests", () => {
  const plan = planOf(["scripts/gates.ts"], HUB_NARROWED);
  expect(runsWholeSuite(plan.matrix)).toBe(false);
  expect(plan.areas).toContain("gates");
  expect(
    plan.matrix.include.some((leg) => leg.paths?.includes("./scripts/")),
  ).toBe(true);
});

test("a narrowed file beside one that is not still runs the whole suite", () => {
  const plan = planOf(["bun.lock", "package.json"], HUB_NARROWED);
  expect(runsWholeSuite(plan.matrix)).toBe(true);
  expect(plan.validation.profiles).toContain("deep");
});

test("only a pull request into hub-1.0 narrows, and only its listed paths", () => {
  expect(narrowedFiles({ GITHUB_BASE_REF: "hub-1.0" })).toEqual(HUB_NARROWED);
  for (const base of ["main", "", "constructor", undefined])
    expect(narrowedFiles({ GITHUB_BASE_REF: base }).size, String(base)).toBe(0);
});

test("narrowing the test matrix keeps the changed files' generators in the plan", () => {
  const lock = planOf(["bun.lock"], HUB_NARROWED).validation;
  expect(lock.localChecks).toContain("bun install");
  expect(lock.verificationChecks).toContain(
    "bun install --frozen-lockfile --dry-run --silent",
  );
  const catalog = planOf(
    [".config/change-areas.yaml"],
    HUB_NARROWED,
  ).validation;
  expect(catalog.localChecks).toContain("bun scripts/review-risk.ts --write");
  expect(catalog.verificationChecks).toContain(
    "bun scripts/review-risk.ts --check",
  );
});

test("an overlapping directory requires its separate suite under both CI seed policies", () => {
  const file = "scripts/gates.ts";
  const catalog = structuredClone(jig);
  const selection = catalog.areas["ci-selection"];
  const website = catalog.areas.website;
  if (!selection?.validation || !website)
    throw new Error("missing fixture area");
  selection.validation.ownTests = "bun run test ./scripts/ ./website/sub/";
  website.impliedBy.push("ci-selection");

  // No reached tests can independently select the website job.
  const tracked = ["scripts/example.test.ts", "website/sub/example.test.ts"];
  const normal = planChange([file], catalog, tracked, () => "");
  expect(normal.areas).toContain("website");
  const narrowed = planChange([file], catalog, tracked, () => "", HUB_NARROWED);
  expect(narrowed.areas).not.toContain("website");
  expect(runsWholeSuite(narrowed.matrix)).toBe(false);
  expect(
    narrowed.matrix.include.some((leg) =>
      leg.paths?.split(" ").includes("./website/sub/"),
    ),
  ).toBe(true);
  expect(catalogProblems(catalog)).toEqual([
    "hub-1.0: scripts/gates.ts selects ./website/sub/ but does not select website's separate suite ./website/",
  ]);

  // An implication from a seed retained by the narrowed policy covers the overlap.
  website.impliedBy.push("gates");
  expect(catalogProblems(catalog)).toEqual([]);
});

test("on Jig's catalog a narrowed run that reaches the package suites takes a leg for each share of its files, up to the whole suite's number", () => {
  const plan = planOf(["packages/hub/src/main.ts"]);
  expect(runsWholeSuite(plan.matrix)).toBe(false);
  const legs = plan.matrix.include.filter((leg) => leg.part === "tests");
  const paths = legs[0]?.paths?.split(" ") ?? [];
  expect(paths).toContain("./tools/packages/");
  const files = countTestFiles(
    tracked,
    paths.map((path) => path.replace("./", "")),
  );
  expect(legs).toHaveLength(
    Math.min(FULL_SHARDS, Math.ceil(files / FILES_PER_SHARD)),
  );
});
