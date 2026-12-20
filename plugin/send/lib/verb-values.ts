/**
 * The verbs of `jig send`, a closed list in code: for each, the stations
 * that take it, whether it is a person's command, the arguments it takes and
 * what it asks for. `verbs.ts` parses a request from this table, and the Jig
 * Protocol's Addresses chapter is generated from it
 * (`plugin/protocol/addresses.md`). Which record a verb writes, and whose
 * writer writes it, is the planner's (`assign.ts`, `labels.ts`, `answer.ts`,
 * `mailbox.ts`).
 *
 * A person's command (every verb but the mailbox's) is refused in a session
 * the line started (`shared/launched-session.ts`).
 */
import type { Station } from "../../shared/address.ts";
import { GATE_NAMES } from "../../skills/drive-pr/scripts/lib/state/mailbox-values.ts";

/** What `answer` takes after the address, as its usage names it. */
export const ANSWER_ARGS =
  "<key> <text> | <key> --approve|--choose <option> [--note <text>] [--decision <digest>] | --all --approve [--decision-set <token>] | [<key>] --all --choose <option> [--note <text>] [--decision-set <token>]";

/** One verb: the stations that take it, whether it is a person's command, its arguments and its meaning. */
export interface VerbSpec {
  readonly stations: readonly Station[];
  /** A person's command: refused in a session the line started. */
  readonly person: boolean;
  /** Its arguments, as the usage names them; empty for none. */
  readonly args: string;
  readonly meaning: string;
}

/** The verbs of `jig send`, in the order a usage error lists them. */
export const SEND_VERBS = {
  assign: {
    stations: ["pickup"],
    person: true,
    args: "",
    meaning:
      "Hand the item to the line: assign it to the factory identity and, when it is in no dispatch state, move it into the first one, for the dispatcher's next tick to pick up",
  },
  accept: {
    stations: ["pickup"],
    person: true,
    args: "",
    meaning:
      "Request a fresh epic acceptance review for the current children and description. The owner host reads the request on the epic and starts its enabled epic-accept stage when ready",
  },
  drive: {
    stations: ["drive"],
    person: true,
    args: "",
    meaning:
      "Ask for a drive on a pull request that has none: the drive command label, which the dispatcher's next tick arms a drive for",
  },
  rearm: {
    stations: ["drive"],
    person: true,
    args: "",
    meaning:
      "Ask for a stopped drive to be re-armed by binding the request to that stop and adding the rearm command label",
  },
  "withdraw-rearm": {
    stations: ["drive"],
    person: true,
    args: "",
    meaning:
      "Withdraw a pending re-arm request and remove its rearm command label",
  },
  hold: {
    stations: ["drive", "followup", "pickup"],
    person: true,
    args: "[--until-merged <PR> | --until-closed <ITEM>] (pickup only)",
    meaning:
      "Keep the line off a pull request with the hold command label, or keep a tracker item out of pickups and batches with a hold on its dispatcher host",
  },
  release: {
    stations: ["drive", "followup", "pickup"],
    person: true,
    args: "",
    meaning:
      "Withdraw the pull request's hold label or the tracker item's hold on its dispatcher host",
  },
  answer: {
    stations: ["drive", "followup", "pickup"],
    person: true,
    args: ANSWER_ARGS,
    meaning:
      "Answer a parked question or a need's decision by approving or choosing one of its options. A drive also takes free text and bulk answers. Use --all --approve for every eligible recommendation or --all --choose for one shared decision. Give a key when several decisions offer the option. A real structured answer needs the digest shown by --dry-run unless the park predates digests. Both --all forms require the dry run's set token to send. The re-arm or the dispatcher's next tick reads one comment per item",
  },
  start: {
    stations: ["steward"],
    person: true,
    args: "",
    meaning:
      "Ask the dispatcher of the host that owns the repository to start one steward pass on its next tick, whatever the judgment backlog holds: a request kept on that host, refused, with the rule named, while a steward pass holds the repository or the host's hourly steward budget is spent",
  },
  retest: {
    stations: ["account"],
    person: true,
    args: "",
    meaning:
      "Ask the local dispatcher's next tick to run the provider account's credential command without waiting for its automatic retry time. This makes no model call",
  },
  clear: {
    stations: ["account"],
    person: true,
    args: "",
    meaning:
      "Ask the local dispatcher's next tick to clear the provider account's credential need and credential wall",
  },
  "quota-failure": {
    stations: ["account"],
    person: false,
    args: "--consumer <name> [--window <window>] [--reset-at <iso>] [--reason <text>]",
    meaning:
      "Report that an outside consumer sharing the local account failed on its quota: writes a report under the dispatch state that walls the account until the reported reset (or wall_backoff) and raises an urgent shared-account-quota need",
  },
  pause: {
    stations: ["drive"],
    person: false,
    args: "",
    meaning:
      "Pause a running drive at its next round boundary: a directive in the mailbox of the working tree that holds the drive on this machine",
  },
  resume: {
    stations: ["drive"],
    person: false,
    args: `<${GATE_NAMES.join("|")}>`,
    meaning:
      "Withdraw the mailbox directive it names, so the drive goes on past it",
  },
  stop: {
    stations: ["drive"],
    person: false,
    args: "",
    meaning:
      "Stop a running drive at its next round boundary: a mailbox directive",
  },
  "hold-push": {
    stations: ["drive"],
    person: false,
    args: "",
    meaning:
      "Hold a running drive's pushes: a mailbox directive the driver checks before each push",
  },
} as const satisfies Record<string, VerbSpec>;
