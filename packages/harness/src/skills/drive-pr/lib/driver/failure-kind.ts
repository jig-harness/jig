/** The typed read-failure marker from a final CI child that exits 1. */
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import type { RunResult } from "../../../../../../../plugin/shared/drive/proc.ts";

const READ_FAILURE = "jig:final-ci:read-failed";

export function failFinalCiRead(message: string): never {
  process.stdout.write(`${READ_FAILURE}\n`);
  fail(1, message);
}

export function childFailureKind(result: RunResult): "read" | "tool" {
  return result.code === 1 && result.stdout.trim() === READ_FAILURE
    ? "read"
    : "tool";
}
