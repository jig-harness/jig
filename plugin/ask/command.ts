/**
 * Optique command definition for `jig ask`. Kept separate from `cli.ts` so
 * `jig --help`, `jig ask --help`, and shell completion parse without loading
 * station readers or forge/tracker clients.
 */
import { stationList } from "../shared/address.ts";
import { dateValue } from "../shared/command-line.ts";
import {
  argument,
  command,
  type InferValue,
  message,
  object,
  option,
  optional,
  string,
  text,
} from "../shared/vendor/optique.mjs";

export const askCommand = command(
  "ask",
  object({
    address: optional(
      argument(string({ metavar: "ADDRESS" }), {
        description: message`station@owner/name#key, such as drive@jig-harness/jig#456, or account@host#name for a local provider account. The stations are ${text(stationList())}; the repository may be its short name where the dispatch file lists one of that name, or left out inside its checkout.`,
      }),
    ),
    key: optional(
      argument(string({ metavar: "KEY" }), {
        description: message`The key, where the address leaves it out: drive@jig 456.`,
      }),
    ),
    json: option("--json", {
      description: message`Print the answer as one JSON object.`,
    }),
    thread: option("--thread", {
      description: message`Add the address's correspondence: requests, questions, answers, launches and outcomes, the newest first cut to a window.`,
    }),
    since: optional(
      option("--since", dateValue, {
        description: message`With the thread, every entry from this date on.`,
      }),
    ),
    all: option("--all", {
      description: message`With the thread, every entry.`,
    }),
    waiting: option("--waiting", {
      description: message`List every address that waits on a person, from the newest tick's line; no forge or tracker call.`,
    }),
    settled: option("--settled", {
      description: message`List what left the line in the last day and how (a person answered, a rule of the tick, the steward, or its facts changed), with the answers that did not settle their need, from the newest tick's line; no forge or tracker call.`,
    }),
    person: optional(
      option("--person", string({ metavar: "LOGIN" }), {
        description: message`With --waiting or --settled, only entries that name this person's login.`,
      }),
    ),
  }),
  {
    brief: message`Ask a station of the line where it stands: who holds it, its state, what it waits on and its last outcome.`,
    description: message`Reads the records the station leaves (the drive ledger, the launch claims and follow-up markers on the pull request, the tracker claim, and on this machine the launch records, the outcome log and the drive's own listing) and prints one answer. It writes nothing.`,
  },
);

export type AskArguments = InferValue<typeof askCommand>;
