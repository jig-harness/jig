// What the harness reads as an operator's statement of the registries
// (`OP-ID-11`): the file's two lists, and every form of it that says nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  const ask = (uid = process.getuid?.()) =>
    operatorStatement({
      recordPath: join(dir, "installation.json"),
      caller: { cwd: import.meta.dir, uid },
      running: { platform: "none", executable: "none" },
    });
  const read = (value?: unknown) => {
    const file = join(dir, "registries.json");
    rmSync(file, { force: true });
    if (value !== undefined)
      writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    return ask();
  };

  // Whoever can write this file decides for every owner, so it is believed only
  // where nobody else could have put it.
  test.each<[string, (file: string) => void, string]>([
    [
      "a file that its group can write",
      (file) => chmodSync(file, 0o620),
      "can be written by its group or others",
    ],
    [
      "a file that others can write",
      (file) => chmodSync(file, 0o602),
      "can be written by its group or others",
    ],
    [
      "a link to a file",
      (file) => {
        renameSync(file, `${file}.real`);
        symlinkSync(`${file}.real`, file);
      },
      "is a symbolic link",
    ],
    [
      "a file in a checkout",
      (file) => mkdirSync(join(file, "..", ".git")),
      "is inside a repository checkout",
    ],
  ])("%s is not believed", (_, spoil, reason) => {
    const good = { registries: [], ownersWithoutRegistry: [NO_REGISTRY] };
    expect(read(good).ok).toBe(true);
    const file = join(dir, "registries.json");
    spoil(file);
    const answer = ask();
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    expect(answer).toMatchObject({
      ok: false,
      code: "authority-unverified",
      reason: expect.stringContaining(reason),
    });
  });

  test("a file of another user is not believed", () => {
    expect(read({ registries: [] }).ok).toBe(true);
    expect(ask((process.getuid?.() ?? 0) + 1)).toMatchObject({
      ok: false,
      code: "authority-unverified",
      reason: expect.stringContaining("belongs to another user"),
    });
  });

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
