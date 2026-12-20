#!/usr/bin/env bun
/** Execute the trusted snapshot's configured command using Bun's portable shell. */
import { $ } from "bun";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";

export async function main(): Promise<number> {
  const command = process.argv[2];
  if (!command) fail(1, "policy command is required");
  const result = await $`${{ raw: command }}`
    .env(process.env)
    .nothrow()
    .quiet();
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return result.exitCode;
}

if (import.meta.main) runMain("policy-shell", main);
