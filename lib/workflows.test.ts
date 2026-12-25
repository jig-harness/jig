import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readYaml } from "./workflows.ts";

const dir = mkdtempSync(join(tmpdir(), "jig-workflows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a workflow's list may close at its key's indentation, as GitHub accepts", () => {
  const path = join(dir, "ci.yml");
  writeFileSync(
    path,
    "on:\n  push:\n    branches: [\n      main,\n      next\n    ]\n",
  );
  expect(readYaml(path)).toMatchObject({
    doc: { on: { push: { branches: ["main", "next"] } } },
  });
});
