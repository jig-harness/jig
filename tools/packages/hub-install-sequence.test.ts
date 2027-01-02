// Scope: the numbers the hub installer gives to its harness builds. The build
// itself, and a machine that takes the second one over the first, are in
// hub-install-build.test.ts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { numberBuild, sequenceFile } from "../hub-install/sequence.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const BUN = "1".repeat(40);
const OTHER_BUN = "2".repeat(40);
const DAY = "2027-01-15";

let dir: string;
let key: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jig-sequence-"));
  key = join(dir, "release.key");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One run of the installer: each has a stage of its own. */
const build = (commit: string, bun = BUN, today = DAY) =>
  numberBuild(key, mkdtempSync(join(dir, "stage-")), { commit, bun, today });

test("each build from another commit, or with another Bun, gets the next number", () => {
  // Before the numbers were kept, every build had number 1.
  expect(build(A).sequence).toBe(2);
  expect(build(B).sequence).toBe(3);
  expect(build(B, OTHER_BUN).sequence).toBe(4);
  // Going back to an earlier commit is a new build too.
  expect(build(A).sequence).toBe(5);
});

test("the same build keeps its number and its day, so a rerun signs the same list", () => {
  const first = build(A);
  expect(build(A, BUN, "2027-03-01")).toEqual(first);
  expect(first.date).toBe(DAY);
  expect(build(B, BUN, "2027-03-01").date).toBe("2027-03-01");
});

test("the number is on disk, whole and private, before the build can start", () => {
  const given = build(A);
  const path = sequenceFile(key);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(given);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  for (const stage of readdirSync(dir).filter((n) => n.startsWith("stage-")))
    expect(readdirSync(join(dir, stage))).toEqual([]);
});

const kept = { sequence: 7, commit: A, bun: BUN, date: DAY };
test.each<[string, string]>([
  ["nothing", ""],
  ["a cut-off file", '{"sequence":7,'],
  ["no object", "7"],
  ["null", "null"],
  [
    "number 1, which was every build's",
    JSON.stringify({ ...kept, sequence: 1 }),
  ],
  ["half a number", JSON.stringify({ ...kept, sequence: 2.5 })],
  ["a number in text", JSON.stringify({ ...kept, sequence: "7" })],
  ["a short commit", JSON.stringify({ ...kept, commit: "abc" })],
  ["no Bun", JSON.stringify({ ...kept, bun: undefined })],
  ["a time for the day", JSON.stringify({ ...kept, date: `${DAY}T00:00:00Z` })],
])("a file that holds %s stops the build and is left alone", (_what, text) => {
  const path = sequenceFile(key);
  writeFileSync(path, text, { mode: 0o600 });
  expect(() => build(B)).toThrow(path);
  expect(readFileSync(path, "utf8")).toBe(text);
});

test("a file that others can read, or that has a second name, stops the build", () => {
  const path = sequenceFile(key);
  build(A);
  chmodSync(path, 0o644);
  expect(() => build(B)).toThrow("private regular file");
  chmodSync(path, 0o600);
  linkSync(path, join(dir, "second-name"));
  expect(() => build(B)).toThrow("private regular file");
  rmSync(join(dir, "second-name"));
  expect(build(B).sequence).toBe(3);
  expect(existsSync(key)).toBe(false);
});
