// What the harness reads as an operator's statement of the registries
// (`OP-ID-11`): the file's two lists, and every form of it that says nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { operatorStatement } from "../../../packages/harness/src/local/registries.ts";
import { NAMED, NO_REGISTRY } from "./github-estate.ts";

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the file is trusted for its owner and mode, which Windows does not give",
  ),
)("an operator's statement of the registries", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "jig-registries-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const read = (value?: unknown) => {
    const file = join(dir, "registries.json");
    rmSync(file, { force: true });
    if (value !== undefined)
      writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    return operatorStatement({
      recordPath: join(dir, "installation.json"),
      caller: { cwd: import.meta.dir, uid: process.getuid?.() },
      running: { platform: "none", executable: "none" },
    });
  };

  test("both lists are read, and a file without the second says of nobody that they have none", () => {
    const other = { ...NO_REGISTRY, owner: "other", ownerId: "7" };
    const both = { ...NAMED(), ownersWithoutRegistry: [other] };
    expect(read(both)).toMatchObject({
      ok: true,
      value: {
        file: join(dir, "registries.json"),
        registries: [{ repositoryId: "4004" }],
        ownersWithoutRegistry: [other],
      },
    });
    expect(read({ registries: [] })).toMatchObject({
      ok: true,
      value: { registries: [], ownersWithoutRegistry: [] },
    });
  });

  test.each<[string, unknown, string]>([
    ["no file", undefined, "does not exist, so nothing says where"],
    ["a list", [], "the configuration is not an object"],
    [
      "only owners without a registry",
      { ownersWithoutRegistry: [NO_REGISTRY] },
      "has no list of registries",
    ],
    ["another key", { registries: [], none: true }, 'an unknown key "none"'],
    [
      "a bare yes",
      { registries: [], ownersWithoutRegistry: true },
      "ownersWithoutRegistry is not valid",
    ],
    [
      "an owner without an ID",
      {
        registries: [],
        ownersWithoutRegistry: [{ forgeId: "github.com", owner: "acme" }],
      },
      "ownersWithoutRegistry[0].ownerId is not valid",
    ],
    [
      "an owner as a pattern",
      {
        registries: [],
        ownersWithoutRegistry: [{ ...NO_REGISTRY, ownerId: "*" }],
      },
      "ownersWithoutRegistry[0].ownerId is not valid",
    ],
    [
      "an owner of another forge",
      {
        registries: [],
        ownersWithoutRegistry: [{ ...NO_REGISTRY, forgeId: "forge.example" }],
      },
      "ownersWithoutRegistry[0].forgeId is not valid",
    ],
    [
      "one owner in both lists",
      { ...NAMED(), ownersWithoutRegistry: [NO_REGISTRY] },
      "names a registry of the owner 9001 and also says it has none",
    ],
  ])("%s refuses", (_, value, reason) => {
    expect(read(value)).toMatchObject({
      ok: false,
      code: "authority-unverified",
      reason: expect.stringContaining(reason),
    });
  });
});
