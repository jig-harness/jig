#!/usr/bin/env bun
// Scope: the check that a publication runs first: both public keys of Jig's
// releases stand in `packages/harness/release-keys.json`. Until the owner puts
// them there, no machine could trust what is published, so this fails.
// It is no gate of a pull request: before the first publication it is red.
//
// Usage: bun scripts/check-release-keys.ts [FILE]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { trustFrom } from "../packages/harness/src/trust/keys.ts";

const FILE = join(import.meta.dir, "../packages/harness/release-keys.json");

/** Why nothing may be published by these keys, or undefined. */
export function releaseKeysProblem(text: string): string | undefined {
  let keys: unknown;
  try {
    keys = JSON.parse(text);
  } catch {
    return "it is not JSON";
  }
  const { main, spare } = (keys ?? {}) as Record<string, unknown>;
  if (typeof main !== "string" || typeof spare !== "string")
    return "it does not hold a main and a spare key";
  const trust = trustFrom({ mainKey: main, spareKey: spare }, []);
  return trust.ok ? undefined : trust.reason;
}

if (import.meta.main) {
  const file = process.argv[2] ?? FILE;
  const problem = releaseKeysProblem(readFileSync(file, "utf8"));
  if (problem !== undefined)
    console.error(`Nothing can be published by ${file}: ${problem}`);
  process.exitCode = problem === undefined ? 0 : 1;
}
