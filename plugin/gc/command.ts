/**
 * Optique command definition for `jig gc`. Kept separate from `cli.ts` so
 * `jig --help`, `jig gc --help`, and shell completion parse without loading
 * the collector's runtime modules.
 */
import { ExitError } from "../shared/cli.ts";
import { pathValue, USAGE_EXIT } from "../shared/command-line.ts";
import {
  argument,
  choice,
  command,
  constant,
  flag,
  formatMessage,
  type InferValue,
  map,
  message,
  object,
  option,
  optional,
  or,
  parse,
  type ValueParser,
  withDefault,
} from "../shared/vendor/optique.mjs";
import type { KindName } from "./types.ts";

const KINDS = [
  "worktrees",
  "tool-state",
  "scratch",
  "receipts",
  "orca-terminals",
  "dispatch-state",
] as const satisfies readonly KindName[];

/** A day's receipts (`2026-10-31`) or one run's id, as `receiptPaths` names them. */
export const RECEIPT_QUERY = /^(?:\d{4}-\d{2}-\d{2}|[\dTZ.-]+-\d+-[a-f\d-]+)$/;
const receiptQuery: ValueParser<"sync", string> = {
  mode: "sync",
  metavar: "DATE|RUN-ID",
  placeholder: "",
  parse: (input) =>
    RECEIPT_QUERY.test(input)
      ? { success: true, value: input }
      : {
          success: false,
          error: message`Expected a date (YYYY-MM-DD) or a run id, but got ${input}.`,
        },
  format: (value) => value,
};

const collection = object({
  action: constant("collect"),
  mode: optional(
    or(
      map(
        flag("--collect", {
          description: message`Remove what the evidence shows is finished, within the bounds confirmed at install. Without it, the run only reports.`,
        }),
        () => "collect" as const,
      ),
      map(
        flag("--scheduled", {
          description: message`Run as the installed daily job does: collect on the configured weekday or under disk pressure, report otherwise.`,
        }),
        () => "scheduled" as const,
      ),
    ),
  ),
  repository: optional(
    option("--repo", pathValue, {
      description: message`Only this repository. Without it, every repository the machine file registers.`,
    }),
  ),
  kind: optional(
    option("--kind", choice(KINDS, { metavar: "KIND" }), {
      description: message`Only this kind of resource.`,
    }),
  ),
  json: option("--json", {
    description: message`Print the receipt as JSON.`,
  }),
});

const installation = command(
  "install",
  object({
    action: constant("install"),
    repository: optional(
      option("--repo", pathValue, {
        description: message`The repository to register. Without it, the current checkout.`,
      }),
    ),
    confirm: option("--yes", {
      description: message`Write what the preview shows.`,
    }),
    uninstall: optional(
      object({
        uninstall: flag("--uninstall", {
          description: message`Remove the repository's entry instead. The job stays while any entry remains.`,
        }),
        machine: option("--machine", {
          description: message`With --uninstall, remove every entry and the job.`,
        }),
      }),
    ),
  }),
  {
    brief: message`Register a repository and install the daily job.`,
    description: message`Previews the repository's bounds and the daily scheduler job; --yes writes them. The same as jig install gc, or with --uninstall jig uninstall gc; kept for the command lines that use this form.`,
    hidden: true,
  },
);

const receipts = command(
  "receipts",
  object({
    action: constant("receipts"),
    query: optional(
      argument(receiptQuery, {
        description: message`List that day's receipts, or print the run with that id. Without it, list every receipt.`,
      }),
    ),
  }),
  {
    brief: message`List the receipts of earlier runs, or print one.`,
    description: message`The same as jig receipts gc; kept for the command lines that use this form.`,
    hidden: true,
  },
);

/**
 * `jig gc`: a report by default. Its `install` and `receipts` subcommands do
 * what the lifecycle verbs `jig install gc` and `jig receipts gc` do, and stay
 * for the command lines that use them, hidden from help.
 */
export const gcCommand = command(
  "gc",
  withDefault(or(installation, receipts, collection), {
    action: "collect",
    mode: undefined,
    repository: undefined,
    kind: undefined,
    json: false,
  } as const),
  {
    brief: message`Report and collect what agent sessions leave on this machine.`,
    description: message`Reports the scratch directories, tool state, worktrees, old receipts, idle Orca run tabs and the dispatcher's state past its retention (the repository's kinds, the machine's Orca kind, which the user's gc.orca.command enables, and its dispatch-state kind), with the evidence that their owners have finished, and writes a receipt for the run. Nothing is removed unless the run collects: with --collect, or with --scheduled on the configured collection weekday or under disk pressure.`,
  },
);

export type GcArguments = InferValue<typeof gcCommand>;

/** `jig gc`'s arguments (those after `gc`), or a usage error (exit 2). */
export function argumentsFor(argv: string[]): GcArguments {
  const result = parse(gcCommand, ["gc", ...argv]);
  if (!result.success)
    throw new ExitError(USAGE_EXIT, formatMessage(result.error));
  return result.value;
}
