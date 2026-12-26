import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import { dealt, runFiles, storageParts } from "./hub-postgres-storage-parts.ts";

const design = join(import.meta.dir, "../design");
const storageTests = readdirSync(design)
  .filter((name) => /^hub-storage.*\.test\.ts$/.test(name))
  .map((name) => `tools/design/${name}`)
  .sort();

test("the parts together are every storage test, each of them once", () => {
  expect(storageTests.length).toBeGreaterThan(30);
  expect(storageParts.flat().sort()).toEqual(storageTests);
});

test("each part has a test file of its own", () => {
  const files = readdirSync(import.meta.dir).filter((name) =>
    /^hub-postgres-storage-\d+\.test\.ts$/.test(name),
  );
  expect(files.sort()).toEqual(
    storageParts.map((_, n) => `hub-postgres-storage-${n + 1}.test.ts`),
  );
});

test("a storage test that nobody measured goes to a part by itself", () => {
  const added = "tools/design/hub-storage-added.test.ts";
  const parts = dealt([...storageTests, added], storageParts.length);
  expect(parts.filter((part) => part.includes(added))).toHaveLength(1);
  expect(parts.flat().sort()).toEqual([...storageTests, added].sort());
});

test("a file that hangs is a timeout with its name, apart from one that fails and one that never started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const hanging = join(dir, "is-hanging");
    const made = (name: string, body: string) => {
      const file = join(dir, `${name}.test.ts`);
      writeFileSync(
        file,
        `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
test("made up", async () => { ${body} });
test.skip("left out", () => {});
`,
      );
      return file;
    };
    const passes = made("passes", "expect(1).toBe(1);");
    const fails = made("fails", 'expect("this one").toBe("wrong");');
    const hangs = made(
      "hangs",
      `writeFileSync(${JSON.stringify(hanging)}, ""); await new Promise(() => setInterval(() => {}, 1_000));`,
    );
    const waits = made("waits", "expect(1).toBe(1);");

    const deadline = new AbortController();
    const running = runFiles([passes, fails, hangs, waits], deadline.signal, 1);
    await eventually("the made-up file hangs", () => existsSync(hanging));
    deadline.abort();
    const { times, problems } = await running;

    const [unfinished = "", failures = ""] = problems.split("1 file failed:");
    const [timeouts = "", unstarted = ""] = unfinished.split("1 file never");
    expect(timeouts).toMatch(/^1 file still ran at the deadline and was ended/);
    expect(timeouts).toMatch(/\/hangs\.test\.ts, after \d+\.\d s/);
    expect(unstarted).toMatch(/^ started, since the time was over:/);
    expect(unstarted).toContain(waits);
    expect(failures).toContain(`${fails}: expected exit 0, got 1`);
    expect(failures).toContain("this one");
    // The exit code of a killed child, where it is said. The digits alone are
    // also in a run time like "137.00ms".
    expect(problems).not.toContain("got 137");
    expect(problems).not.toContain(passes);

    const rows = times.split("\n");
    const seconds = rows.slice(0, -1).map((row) => Number.parseFloat(row));
    expect(seconds).toHaveLength(3);
    expect(seconds).toEqual(seconds.toSorted((a, b) => b - a));
    expect(times).toContain(`${passes} (1 pass, 1 skip)`);
    expect(times).toContain(`${hangs} (still running)`);
    expect(rows.at(-1)).toContain(`${waits} (not started)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a file that cannot be started fails by itself, and the files beside it end first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-storage-parts-"));
  try {
    const slow = join(dir, "slow.test.ts");
    writeFileSync(
      slow,
      `import { test } from "bun:test";
test("made up", () => Bun.sleep(300));
`,
    );
    const { times, problems } = await runFiles(
      ["no\0such.test.ts", slow],
      new AbortController().signal,
      2,
    );
    expect(problems).toMatch(/^1 file failed:/);
    expect(times).toContain(`${slow} (1 pass)`);
    expect(times).toContain("such.test.ts (failed)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
