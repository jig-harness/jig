import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { dealt, storageParts } from "./hub-postgres-storage-parts.ts";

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
