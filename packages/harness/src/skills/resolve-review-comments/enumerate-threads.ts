#!/usr/bin/env bun
/** Enumerate and label one thread stream; a failed producer never becomes an empty pass. */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { run } from "../../../../../plugin/shared/proc.ts";
import { runSibling, skillArgv } from "../self.ts";

export async function enumerateThreads(
  argv: string[],
  execute: typeof run = run,
  sibling: typeof runSibling = runSibling,
): Promise<{ code: number; stdout: string }> {
  const listed = await execute(
    skillArgv("resolve-review-comments", "list-unresolved-threads", argv),
    { timeoutSec: 120, stderr: "inherit" },
  );
  if (listed.code !== 0) return { code: listed.code, stdout: "" };
  const labelled = await sibling(
    "drive-pr",
    "self-inflicted",
    argv.filter((arg) => /^\d+$/.test(arg)),
    { timeoutSec: 120, stdin: listed.stdout, stderr: "inherit" },
  );
  return {
    code: labelled.code,
    stdout: labelled.code === 0 ? labelled.stdout : "",
  };
}

export async function main(): Promise<number> {
  const result = await enumerateThreads(process.argv.slice(2));
  process.stdout.write(result.stdout);
  return result.code;
}

if (import.meta.main) runMain("enumerate-threads", main);
