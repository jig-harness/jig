#!/usr/bin/env bun
/** Compatibility entry point for starting a newly filed issue for the line. */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { parseArgs } from "node:util";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";
import { runStart } from "../../../../../plugin/shared/pickup/start-command.ts";
import { UsageError } from "../../../../../plugin/shared/pickup/cli.ts";
import { TrackerRequestError } from "../../../../../plugin/shared/tracker/port.ts";
import type { StartResult } from "../../../../../plugin/shared/tracker/start-for-line.ts";
import { handOffResult } from "./lib/hand-off.ts";

const USAGE = "usage: hand-off.ts <issue-key> --to <identity> [--no-wait]";
const OPTIONS = {
  allowPositionals: true,
  options: {
    to: { type: "string" },
    "no-wait": { type: "boolean" },
  },
} as const;

async function main(argv: string[]): Promise<number> {
  const { key, to, wait } = parse(argv);
  try {
    const results = await runStart(
      [key, "--to", to, ...(wait ? [] : ["--no-wait"])],
      () => Promise.resolve(""),
    );
    const [item] = results;
    if (item === undefined) return 1;
    console.log(formatJson(handOffResult(item)));
    return item.outcome === "started" ? 0 : 3;
  } catch (error) {
    if (error instanceof UsageError) fail(2, error.message, USAGE);
    if (!(error instanceof TrackerRequestError)) throw error;
    const refusal: StartResult = {
      issue: key,
      to,
      state: null,
      assigned: false,
      moved: false,
      outcome: "refused",
      reason: error.message,
    };
    console.log(formatJson(handOffResult(refusal)));
    return 3;
  }
}

/** The issue key, the identity and whether to wait; a malformed command line exits 2. */
function parse(argv: string[]): { key: string; to: string; wait: boolean } {
  let parsed: ReturnType<typeof parseArgs<typeof OPTIONS>>;
  try {
    parsed = parseArgs({ args: argv, ...OPTIONS });
  } catch (error) {
    fail(2, error instanceof Error ? error.message : String(error), USAGE);
  }
  const { values, positionals } = parsed;
  const [key, ...extra] = positionals;
  if (key === undefined || extra.length > 0)
    fail(2, "name exactly one issue key", USAGE);
  const to = values.to?.trim();
  if (to === undefined || to === "")
    fail(2, "--to names the identity to hand the issue to", USAGE);
  return { key, to, wait: values["no-wait"] !== true };
}

if (import.meta.main) runMain("hand-off", () => main(process.argv.slice(2)));

export { main, parse };
