import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE } from "./models.ts";

const repoRoot = join(import.meta.dir, "../../..");
const flat = (text: string) => text.replace(/\s+/g, " ");

const ALL = Object.values(EVIDENCE).flat();

test.each(ALL)("$says: $file still says so", ({ file, holds }) => {
  expect(flat(readFileSync(join(repoRoot, file), "utf8"))).toContain(holds);
});
