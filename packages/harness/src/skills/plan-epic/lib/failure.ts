/**
 * What a planner command's exit code and report are for an error that ended
 * it. A tracker failure passes through with its class (5 to 12,
 * `do-item/scripts/tracker.ts`'s `failureExit`); the planner's own exits are
 * `exits.ts`.
 */

import { failureExit } from "../../../../../../plugin/shared/pickup/failure-exit.ts";
import {
  DriftError,
  PartialApplyError,
  RenderVerificationError,
} from "./apply.ts";
import { EXIT, isTrackerExit, UsageError } from "./exits.ts";
import { PlanError } from "./plan.ts";

/** The report of an apply that stopped partway: what landed, what was written but not verified, and where it stopped. */
function partialFailure(err: PartialApplyError): {
  code: number;
  lines: string[];
} {
  const lines = [
    err.message,
    `Applied rows: ${err.applied.map((r) => r.key).join(", ") || "(none)"}`,
    ...(err.unverified.length > 0
      ? [
          `Written, unverified (the read-back failed): ${err.unverified.map((r) => r.key).join(", ")}`,
        ]
      : []),
    `Changeset digest: ${err.digest}`,
  ];
  if (err.auditCommentError)
    lines.push(`WARNING: epic audit comment failed: ${err.auditCommentError}`);
  if (err.cause instanceof RenderVerificationError) {
    lines.push(
      "The tracker changed the Execution Plan section on save; do not retry blindly — inspect the saved section before approving another write.",
    );
    return { code: EXIT.renderMismatch, lines };
  }
  lines.push(
    "The failed row may have partial effects; read the tracker before retrying.",
  );
  if (err.cause instanceof DriftError) return { code: EXIT.drift, lines };
  const { code, line } = failureExit(err.cause);
  return {
    code: isTrackerExit(code) ? code : EXIT.partial,
    lines: [line, ...lines],
  };
}

/** The exit code and report lines for an error that ended a command. */
export function failure(err: unknown): { code: number; lines: string[] } {
  if (
    err instanceof UsageError ||
    err instanceof PlanError ||
    (err instanceof TypeError &&
      "code" in err &&
      String(err.code).startsWith("ERR_PARSE_ARGS"))
  )
    return { code: EXIT.usage, lines: [err.message] };
  if (err instanceof PartialApplyError) return partialFailure(err);
  if (err instanceof DriftError)
    return { code: EXIT.drift, lines: [err.message] };
  if (err instanceof RenderVerificationError)
    return { code: EXIT.renderMismatch, lines: [err.message] };
  const { code, line } = failureExit(err);
  if (isTrackerExit(code)) return { code, lines: [line] };
  return {
    code: EXIT.error,
    lines: [err instanceof Error ? (err.stack ?? err.message) : String(err)],
  };
}

/** The command-line entry every planner script shares: run `main` on the arguments and set the exit code from its result or its error. */
export function runCli(main: (argv: string[]) => Promise<number>): void {
  void exitOf(main).then((code) => {
    process.exitCode = code;
  });
}

/** The exit code `runCli` gives `main`, for a program that runs it inside itself. */
export async function exitOf(
  main: (argv: string[]) => Promise<number>,
): Promise<number> {
  try {
    return await main(process.argv.slice(2));
  } catch (err) {
    const { code, lines } = failure(err);
    for (const line of lines) console.error(line);
    return code;
  }
}
