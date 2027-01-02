#!/usr/bin/env bun
// Scope: the public install script, made from `install.sh` beside this file:
// the two public keys, the pinned Bun and the program that checks a release
// are written into it. A publication takes the keys from
// `packages/harness/release-keys.json`. A build that only tries itself out
// gives its own throwaway keys, so the script it makes trusts nothing else.
//
// Usage: bun tools/packages/release/install-script.ts --out FILE
//          [--main-key FILE --spare-key FILE]
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import written from "../../../packages/harness/release-keys.json";
import { pairIn } from "../../../packages/harness/src/trust/release-keys.ts";
import pin from "./bun-pin.json";

const ROOT = join(import.meta.dir, "../../..");

export interface ScriptKeys {
  readonly main: string;
  readonly spare: string;
}
export type BunPin = typeof pin;

/** The program that the script carries, as one file without an import of its own. */
export async function checkingProgram(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(ROOT, "packages/harness/src/first-install/fetch.ts")],
    target: "bun",
    minify: true,
  });
  const [file] = built.outputs;
  assert(
    built.success && file !== undefined && built.outputs.length === 1,
    `the program of the script: ${built.logs.join("\n")}`,
  );
  return file.text();
}

/** The script with these keys. Nothing but the marks is changed. */
export function installScript(
  keys: ScriptKeys,
  program: string,
  bun: BunPin = pin,
): string {
  const values: Readonly<Record<string, string>> = {
    MAIN_KEY: keys.main,
    SPARE_KEY: keys.spare,
    BUN_VERSION: bun.version,
    "BUN_linux-x64": bun["linux-x64"],
    "BUN_linux-arm64": bun["linux-arm64"],
    "BUN_darwin-x64": bun["darwin-x64"],
    "BUN_darwin-arm64": bun["darwin-arm64"],
  };
  for (const value of Object.values(values))
    assert.match(
      value,
      /^[\w.+/=-]+$/,
      "a value of the install script has other characters",
    );
  assert.doesNotMatch(
    program,
    /^JIG_PROGRAM$/m,
    "the program holds the line that ends it",
  );
  const template = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
  return template.replace(/@([A-Z]\w*(?:-\w+)?)@/g, (mark, name: string) =>
    name === "PROGRAM" ? program.trimEnd() : (values[name] ?? mark),
  );
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      "main-key": { type: "string" },
      "spare-key": { type: "string" },
    },
  });
  const main = values["main-key"];
  const spare = values["spare-key"];
  if (
    values.out === undefined ||
    (main === undefined) !== (spare === undefined)
  ) {
    console.error(
      "usage: install-script.ts --out FILE [--main-key FILE --spare-key FILE]",
    );
    return 2;
  }
  const keys =
    main === undefined || spare === undefined
      ? written
      : {
          main: readFileSync(main, "utf8").trim(),
          spare: readFileSync(spare, "utf8").trim(),
        };
  if (main !== undefined) {
    const pair = pairIn(keys);
    if (!pair.ok) {
      console.error(pair.reason);
      return 1;
    }
  }
  writeFileSync(values.out, installScript(keys, await checkingProgram()));
  chmodSync(values.out, 0o755);
  return 0;
}

if (import.meta.main) process.exitCode = await main();
