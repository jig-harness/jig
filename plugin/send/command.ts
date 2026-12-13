/**
 * Optique command definition for `jig send`. Kept separate from `cli.ts` so
 * `jig --help`, `jig send --help`, and shell completion parse without loading
 * station readers, writers, or wake handlers.
 */
import { pickupConditionOptions } from "../shared/pickup-condition-options.ts";
import {
  argument,
  command,
  type InferValue,
  message,
  multiple,
  object,
  option,
  optional,
  string,
} from "../shared/vendor/optique.mjs";

export const sendCommand = command(
  "send",
  object({
    words: multiple(
      argument(string({ metavar: "WORD" }), {
        description: message`The address (station@owner/name#key, or the address and its key as two words: drive@jig 456; a steward address names its repository alone: steward@owner/name; a local account uses account@host#name), then the verb and its arguments. The verbs: assign (pickup); drive, rearm, answer <key> <text>, answer --all --approve, answer [<key>] --all --choose <option>, pause, resume <hold-push|pause|stop>, stop, hold-push (drive); answer <key> --approve|--choose <option> (drive, followup, pickup); hold, release (drive, followup, pickup); start (steward); retest, clear, quota-failure (account).`,
      }),
    ),
    approve: option("--approve", {
      description: message`answer: choose the option the parked decision recommends.`,
    }),
    choose: optional(
      option("--choose", string({ metavar: "OPTION" }), {
        description: message`answer: choose the parked decision's option of this name.`,
      }),
    ),
    note: optional(
      option("--note", string({ metavar: "TEXT" }), {
        description: message`answer: add one line beside --approve or --choose that narrows the option or sets a condition on it.`,
      }),
    ),
    all: option("--all", {
      description: message`answer: approve each eligible recommendation with --approve, or choose one option for a shared decision with --choose and an optional --note. Give a key to select the decision when several offer that option.`,
    }),
    decision: optional(
      option("--decision", string({ metavar: "DIGEST" }), {
        description: message`answer: the digest of the framing you read, as the dry run printed it; the send refuses when the park's digest is another.`,
      }),
    ),
    decisionSet: optional(
      option("--decision-set", string({ metavar: "TOKEN" }), {
        description: message`answer --all: the set token the dry run printed; the send refuses when the eligible items or their digests changed.`,
      }),
    ),
    ...pickupConditionOptions({
      merged: message`pickup hold: release the hold when this repository's pull request merges.`,
      closed: message`pickup hold: release the hold when another item on the configured tracker closes.`,
    }),
    consumer: optional(
      option("--consumer", string({ metavar: "NAME" }), {
        description: message`account quota-failure: the outside consumer that hit the account's quota limit.`,
      }),
    ),
    window: optional(
      option("--window", string({ metavar: "WINDOW" }), {
        description: message`account quota-failure: the usage window that failed (e.g. short, weekly).`,
      }),
    ),
    resetAt: optional(
      option("--reset-at", string({ metavar: "ISO" }), {
        description: message`account quota-failure: when the quota window resets (UTC ISO timestamp); defaults to wall_backoff when omitted.`,
      }),
    ),
    reason: optional(
      option("--reason", string({ metavar: "TEXT" }), {
        description: message`account quota-failure: short single-line summary of the quota failure.`,
      }),
    ),
    dryRun: option("--dry-run", {
      description: message`Print what the send would write, and write nothing.`,
    }),
    as: optional(
      option("--as", string({ metavar: "LOGIN" }), {
        description: message`Refuse unless this machine writes as LOGIN: the forge login, the tracker user for item commands, or the local user for an account command.`,
      }),
    ),
  }),
  {
    brief: message`Tell a station of the line what to do: write the one record its reader acts on.`,
    description: message`Checks the request against the station's records first, as jig ask reads them, prints the repository, the login it writes as, the record and its reader, then writes the record: a tracker assignment, a dispatch label, an answer comment, a directive in a drive's mailbox on this machine, or a request for a steward pass on the dispatcher host that owns the repository.`,
  },
);

export type SendArguments = InferValue<typeof sendCommand>;
