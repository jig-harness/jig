import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";

const protocol = join(import.meta.dirname, "..", "..", "packages", "protocol");
let scratch: string;
const dir = () => scratch;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-generate-")));
  // The generator also reads the contract declarations in src/, which import
  // the package's dependencies from the root's hoisted node_modules.
  for (const sub of ["scripts", "schema", "src"])
    cpSync(join(protocol, sub), join(dir(), sub), { recursive: true });
  symlinkSync(
    join(protocol, "..", "..", "node_modules"),
    join(dir(), "node_modules"),
    "junction",
  );
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const generate = () =>
  expectSpawnExit(
    Bun.spawnSync([process.execPath, join(dir(), "scripts", "generate.ts")], {
      cwd: dir(),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    }),
    0,
    "generate",
  );

test("the generator removes a file it no longer produces and keeps another run's temporary file", () => {
  const generated = join(dir(), "generated");
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, "old-name.ts"), "export const stale = 1;\n");
  mkdirSync(join(generated, "nested"));
  writeFileSync(join(generated, "nested", "x.ts"), "");
  writeFileSync(join(generated, "messages.ts.99999.tmp"), "half");
  generate();
  expect(existsSync(join(generated, "old-name.ts"))).toBe(false);
  expect(existsSync(join(generated, "nested"))).toBe(false);
  expect(existsSync(join(generated, "messages.ts.99999.tmp"))).toBe(true);
  expect(readFileSync(join(generated, "messages.ts"), "utf8")).toContain(
    "PROTOCOL_VERSION",
  );
}, 30_000);

test("an invalid schema is rejected before the generated file changes", () => {
  const schemaFile = join(dir(), "schema", "messages.json");
  const outFile = join(dir(), "generated", "messages.ts");
  generate();
  const before = readFileSync(outFile, "utf8");
  const valid = JSON.parse(readFileSync(schemaFile, "utf8")) as {
    messages: { name: string; fields: Record<string, string> }[];
  };
  for (const bad of [
    { ...valid, version: Number.POSITIVE_INFINITY },
    {
      ...valid,
      messages: [
        { name: "dup", fields: {} },
        { name: "dup", fields: {} },
      ],
    },
    {
      ...valid,
      messages: [{ name: "good", fields: { "bad-name": "string" } }],
    },
    { ...valid, messages: [{ name: "good", fields: { enabled: "boolean" } }] },
    { ...valid, messages: [{ name: "9bad", fields: {} }] },
    { ...valid, messages: [{ name: "class", fields: {} }] },
    { ...valid, messages: [{ name: "string", fields: {} }] },
    '{"version":1,"messages":[{"name":"a","fields":{"id":"string","id":"number"}}]}',
  ]) {
    writeFileSync(
      schemaFile,
      typeof bad === "string" ? bad : JSON.stringify(bad),
    );
    const done = Bun.spawnSync(
      [process.execPath, join(dir(), "scripts", "generate.ts")],
      { cwd: dir(), stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExitNot(done, 0, "generate on an invalid schema");
    expect(done.stderr.toString()).toContain("not a schema");
    expect(readFileSync(outFile, "utf8")).toBe(before);
  }
  writeFileSync(schemaFile, JSON.stringify(valid));
}, 60_000);
