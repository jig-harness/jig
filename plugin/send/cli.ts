/**
 * `jig send <address> <verb> [arguments]`: write one record of a kind the
 * line already reads, and exit (`plugin/protocol/addresses.md`). It types nothing
 * into a session; the record's reader acts on it at its next run. The verbs
 * are a closed list (`lib/verbs.ts`), and each record is written by the
 * writer of the component that owns it.
 *
 * When the record's reader is the dispatcher's tick, and this machine
 * dispatches the repository with the stage the tick acts under, a real send
 * then wakes that repository's tick (`dispatch/lib/wake-tick.ts`): the tick
 * starts when idle, no sooner than a minute after the last one the wake
 * started, rather than at the next timer sweep. The record stays the request; the wake only has
 * it read sooner. A mailbox directive wakes nothing: the driver reads it at
 * its next round.
 *
 * Before it writes, `send` reads the address through `jig ask`'s readers
 * and refuses a request the station cannot take, then prints the
 * repository in full, the login it writes as, the record, its reader and
 * how to take it back. `--dry-run` stops there. `--as <login>` refuses when
 * the machine is signed in as someone else. A machine whose dispatch file
 * says `send: false` refuses every send, and a session the line started
 * (`JIG_LAUNCH` set) is refused the verbs that are a person's.
 *
 * It exits `0` when it sent (or, with `--dry-run`, would send), `1` when it
 * refused or the write failed (an `--all` approval that posted only part of
 * its comments prints what it sent, wakes their reader, names what it did
 * not send and exits `1`), and `2` on a usage error: a malformed
 * address, an unknown station or verb, a verb the station does not take,
 * an answer that names no option or two forms, or an answer's text or note
 * that is not one line within its limit. The answer flags (`--approve`,
 * `--choose`, `--note`, `--all`, `--decision`, `--decision-set`) are the
 * `answer` verb's alone (`lib/answer-request.ts`).
 */
import { ExitError, shellQuote } from "../shared/cli.ts";
import { pickupConditionOptions } from "../shared/pickup-condition-options.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { formatAddress, parseAddress } from "../shared/address.ts";
import { launchOf, LAUNCH_VARIABLE } from "../shared/launched-session.ts";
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
import {
  contextFor,
  type ResolvedAddress,
  resolveAddress,
} from "../ask/cli.ts";
import { readLogin } from "../ask/lib/forge.ts";
import { machineFile } from "../ask/lib/local.ts";
import { reading } from "../ask/lib/reading.ts";
import { parseMs } from "../shared/time.ts";
import { planAnswerRequest } from "./lib/answer.ts";
import {
  planAccountQuotaFailure,
  planAccountRequest,
  type QuotaFailureInput,
} from "./lib/account.ts";
import { openTrackerHere, planTrackerAnswer } from "./lib/answer-tracker.ts";
import { planAssign } from "./lib/assign.ts";
import { planPickupHold } from "./lib/pickup-hold.ts";
import {
  type PickupCondition,
  parsePickupPr,
  readPickupCondition,
} from "../dispatch/lib/pickup-condition.ts";
import { planLabel } from "./lib/labels.ts";
import { planMailbox } from "./lib/mailbox.ts";
import { planStewardStart } from "./lib/steward-start.ts";
import {
  NEXT_TICK,
  type Plan,
  type Planned,
  refused,
  renderPlan,
  shown,
  renderSent,
  writerLogin,
} from "./lib/plan.ts";
import { wakeTick } from "../dispatch/lib/wake-tick.ts";
import {
  isPersonVerb,
  isVerb,
  parseRequest,
  type Request,
} from "./lib/verbs.ts";

/** How `send` exits: sent, refused or failed, a usage error. */
const SEND_EXIT = { SENT: 0, REFUSED: 1, USAGE: 2 } as const;

export const sendCommand = command(
  "send",
  object({
    words: multiple(
      argument(string({ metavar: "WORD" }), {
        description: message`The address (station@owner/name#key, or the address and its key as two words: drive@jig 456; a steward address names its repository alone: steward@owner/name; a local account uses account@host#name), then the verb and its arguments. The verbs: assign (pickup); drive, rearm, answer <key> <text>, answer --all --approve, pause, resume <hold-push|pause|stop>, stop, hold-push (drive); answer <key> --approve|--choose <option> (drive, followup, pickup); hold, release (drive, followup, pickup); start (steward); retest, clear, quota-failure (account).`,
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
      description: message`answer: with --approve, approve every open item whose class the acts table lists as Decide, one comment per item.`,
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

function usage(reason: string): never {
  throw new ExitError(SEND_EXIT.USAGE, shown(`jig send: ${reason}`));
}

function refusal(reason: string): number {
  console.error(shown(`jig send: refused: ${reason}`));
  return SEND_EXIT.REFUSED;
}

/** What this machine and this session allow before anything is read: `null` when both allow the request. */
function standing(request: Request): string | null {
  const machine = machineFile();
  if (!machine.ok)
    return `the dispatch file does not read, so whether this machine allows jig send is not known: ${machine.failure.reason}`;
  if (machine.value?.send === false)
    return `this machine refuses every send: send: false in its dispatch file (${machine.value.path})`;
  const launch = launchOf();
  if (launch !== null && isPersonVerb(request.verb))
    return `${request.verb} is a person's command, and this session was started by the line (${LAUNCH_VARIABLE}=${launch}); a person sends it from their own session`;
  return null;
}

/**
 * A pick-up's answer on another tracker's item: its plan, or the address the
 * forge writers take. The key is checked against the default branch's
 * tracker, never the checkout's, before anything is looked up by it.
 */
async function planPickupAnswer(
  resolved: ResolvedAddress,
  strict: () => ResolvedAddress,
  request: Extract<Request, { verb: "answer"; all: false }>,
  as: string | undefined,
  dryRun: boolean,
): Promise<{ plan: Planned } | { resolved: ResolvedAddress }> {
  if (resolved.address.station !== "pickup") return { resolved: strict() };
  const trackerCtx = contextFor(resolved, reading(), null);
  const opened = await openTrackerHere(trackerCtx, resolved.checkout);
  const canonical = opened.ok
    ? opened.value.keys?.(resolved.address.key)
    : undefined;
  if (!opened.ok || typeof canonical !== "string")
    return { resolved: strict() };
  const address = { ...resolved.address, key: canonical };
  const onTracker = await planTrackerAnswer(
    { ...trackerCtx, address, name: formatAddress(address) },
    request,
    { as, dryRun, open: () => opened },
  );
  if (onTracker !== null) return { plan: onTracker };
  // The key is the default branch's own; the forge writers take it as canonicalized.
  return { resolved: { ...resolved, address } };
}

function isPickupHold(station: string, verb: string): boolean {
  return station === "pickup" && (verb === "hold" || verb === "release");
}

/** The plan of a pick-up's hold or release, or null for any other address or verb. */
function planPickupHoldHere(
  resolved: ResolvedAddress,
  request: Request,
  as: string | undefined,
  condition: PickupCondition | undefined,
): Promise<Planned> | null {
  if (!isPickupHold(resolved.address.station, request.verb)) return null;
  const verb = request.verb === "hold" ? "hold" : "release";
  const ctx = contextFor(resolved, reading(), null);
  return planPickupHold(ctx, resolved.checkout, verb, as, condition);
}

/** The plan of an assignment: the checkout it is written through, else why it cannot be. */
async function planAssignHere(
  resolved: ResolvedAddress,
  as: string | undefined,
): Promise<Planned> {
  const ctx = contextFor(resolved, reading(), null);
  return resolved.checkout === null
    ? refused("no checkout of the repository is known here")
    : planAssign(ctx, resolved.checkout, as);
}

/** Whether `request` is a local account request handled directly without forge resolution. */
function isAccountRequest(
  request: Request,
): request is Extract<Request, { verb: "retest" | "clear" | "quota-failure" }> {
  return (
    request.verb === "retest" ||
    request.verb === "clear" ||
    request.verb === "quota-failure"
  );
}

/** The plan of `request` to the resolved address, or why it is refused. */
async function planFor(
  resolved: ResolvedAddress,
  strict: () => ResolvedAddress,
  request: Request,
  as: string | undefined,
  dryRun: boolean,
  condition?: PickupCondition,
): Promise<Planned> {
  if (isAccountRequest(request))
    return refused("account requests use a local host address");
  const r = reading();
  if (request.verb === "assign") return planAssignHere(resolved, as);
  const held = planPickupHoldHere(resolved, request, as, condition);
  if (held !== null) return held;
  if (request.verb === "answer" && !request.all) {
    const first = await planPickupAnswer(resolved, strict, request, as, dryRun);
    if ("plan" in first) return first.plan;
    resolved = first.resolved;
  }
  const login = writerLogin(
    await readLogin(r, resolved.address.repo),
    as,
    "the forge",
  );
  if (!login.ok) return login;
  const ctx = contextFor(resolved, r, login.value);
  const writesAs = `${login.value}, the login the forge client here is signed in as`;
  switch (request.verb) {
    case "drive":
    case "rearm":
    case "withdraw-rearm":
    case "hold":
    case "release":
      return planLabel(ctx, request.verb, writesAs, dryRun);
    case "answer":
      return planAnswerRequest(ctx, request, {
        login: login.value,
        writesAs,
        dryRun,
        as,
      });
    case "start":
      return planStewardStart(
        ctx,
        resolved.machine.ok ? resolved.machine.value : null,
        resolved.choices.known,
        { login: login.value, writesAs },
      );
    default:
      return planMailbox(ctx, request, login.value, writesAs);
  }
}

/**
 * Hold the target at `address` as `jig send <address> hold` does, under the
 * same checks, without printing its plan or waking the tick: `held` once
 * the hold is written, `already` when a pull request already carries its
 * hold label (a pickup's local hold keeps its first holder on a repeat).
 * `jig dispatch attach --take-over` holds a run's target through it.
 */
export async function holdTarget(
  address: string,
): Promise<Outcome<"held" | "already", "refused">> {
  // A refusal keeps its reason: the command line's usage error would carry only its words wrapped for a terminal.
  let refusedWith: string | null = null;
  const usage = (reason: string): never => {
    refusedWith = reason;
    throw new ExitError(SEND_EXIT.USAGE, reason);
  };
  try {
    const written = parseAddress(address);
    if (!written.ok) return failed("refused", written.failure.reason);
    const { station } = written.value;
    const pickup = station === "pickup";
    const request = parseRequest(station, ["hold"], usage);
    const refusedHere = standing(request);
    if (refusedHere !== null) return failed("refused", refusedHere);
    const strict = () => resolveAddress(address, undefined, usage, pickup);
    const resolved = strict();
    const planned = await planFor(resolved, strict, request, undefined, false);
    if (!planned.ok) {
      // A release that would be taken is a hold that stands.
      const release = parseRequest(station, ["release"], usage);
      if (
        !pickup &&
        (await planFor(resolved, strict, release, undefined, true)).ok
      )
        return ok("already");
      return planned;
    }
    const wrote = await planned.value.write();
    return wrote.ok ? ok("held") : failed("refused", wrote.failure.reason);
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    // A deeper `fail()` printed its reason above and carries only its code.
    return failed(
      "refused",
      refusedWith ??
        `jig send stopped (exit ${error.code}) before writing the hold, for the reason printed above; jig send ${shellQuote(address)} hold --dry-run shows it again`,
    );
  }
}

/** The condition `--until-merged` or `--until-closed` names for a pickup hold, if either is given; a usage error for any other request or for both. */
function pickupConditionOf(
  args: Pick<SendArguments, "untilMerged" | "untilClosed">,
  station: string,
  request: Request,
): PickupCondition | undefined {
  if (args.untilMerged === undefined && args.untilClosed === undefined)
    return undefined;
  if (station !== "pickup" || request.verb !== "hold")
    usage("only pickup hold takes --until-merged or --until-closed");
  if (args.untilMerged === undefined)
    return (
      readPickupCondition({ kind: "item-closed", item: args.untilClosed }) ??
      usage("--until-closed needs an item key")
    );
  if (args.untilClosed !== undefined) usage("name one pickup condition");
  const pr =
    parsePickupPr(args.untilMerged) ??
    usage("--until-merged needs a positive pull request number");
  return { kind: "pr-merged", pr };
}

function singleLineOrUsage(
  raw: string | undefined,
  required: boolean,
  errorText: string,
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") {
    if (required) usage(errorText);
    return null;
  }
  if (/\p{Cc}/u.test(trimmed)) usage(errorText);
  return trimmed;
}

function parseOptionalResetAt(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (!Number.isFinite(parseMs(raw)))
    usage(`--reset-at must be an ISO timestamp (got ${JSON.stringify(raw)})`);
  return raw;
}

/** Validate `--consumer`, `--window`, `--reset-at` and `--reason` for `account quota-failure`. */
function quotaFailureInputOf(
  args: Pick<SendArguments, "consumer" | "window" | "resetAt" | "reason">,
  request: Request,
): QuotaFailureInput | undefined {
  const anySet = [args.consumer, args.window, args.resetAt, args.reason].some(
    (v) => v !== undefined,
  );
  if (request.verb !== "quota-failure") {
    if (anySet)
      usage(
        "only account quota-failure takes --consumer, --window, --reset-at or --reason",
      );
    return undefined;
  }
  const consumer = singleLineOrUsage(
    args.consumer,
    true,
    "quota-failure requires --consumer <name> (single-line non-empty)",
  ) as string;
  const window = singleLineOrUsage(
    args.window,
    false,
    "--window must be a single line",
  );
  const resetAt = parseOptionalResetAt(args.resetAt);
  const reason = (
    args.reason?.trim() || "outside consumer reported quota failure"
  ).replace(/[\r\n]+/g, " ");
  return { consumer, window, resetAt, reason };
}

export async function sendMain(args: SendArguments): Promise<number> {
  const [text, ...rest] = args.words;
  if (text === undefined)
    usage("name an address and a verb: jig send station@owner/name#key <verb>");
  // Without an inline key, the word after the address is its key, unless it is the verb.
  const second =
    text.includes("#") || isVerb(rest[0]) ? undefined : rest.shift();
  const written = parseAddress(text, second);
  if (!written.ok) usage(written.failure.reason);
  const request = parseRequest(written.value.station, rest, usage, {
    approve: args.approve,
    choose: args.choose,
    note: args.note,
    all: args.all,
    decision: args.decision,
    decisionSet: args.decisionSet,
  });
  const condition = pickupConditionOf(args, written.value.station, request);
  const quotaFailure = quotaFailureInputOf(args, request);
  const refusedHere = standing(request);
  if (refusedHere !== null) return refusal(refusedHere);
  if (request.verb === "retest" || request.verb === "clear") {
    const planned = planAccountRequest(
      written.value.key,
      request.verb,
      args.as,
    );
    if (!planned.ok) return refusal(planned.failure.reason);
    return sendPlan(planned.value, null, args.dryRun);
  }
  if (request.verb === "quota-failure") {
    const planned = planAccountQuotaFailure(
      written.value.key,
      quotaFailure as QuotaFailureInput,
      args.as,
    );
    if (!planned.ok) return refusal(planned.failure.reason);
    return sendPlan(planned.value, null, args.dryRun);
  }
  const strict = () =>
    resolveAddress(
      text,
      second,
      usage,
      request.verb === "assign" ||
        isPickupHold(written.value.station, request.verb),
    );
  // A pick-up's answer first meets the tracker the default branch names, its key as written.
  const resolved =
    request.verb === "answer" && !request.all
      ? resolveAddress(text, second, usage, true)
      : strict();
  const planned = await planFor(
    resolved,
    strict,
    request,
    args.as,
    args.dryRun,
    condition,
  );
  if (!planned.ok) return refusal(planned.failure.reason);
  return sendPlan(planned.value, resolved, args.dryRun);
}

/** Print `plan`, then, unless this is a dry run, write it and say what was sent. */
async function sendPlan(
  plan: Plan,
  resolved: ResolvedAddress | null,
  dryRun: boolean,
): Promise<number> {
  console.log(renderPlan(plan, dryRun));
  if (dryRun) return SEND_EXIT.SENT;
  const wrote = await plan.write();
  if (!wrote.ok) {
    console.error(shown(`jig send: not sent: ${wrote.failure.reason}`));
    return SEND_EXIT.REFUSED;
  }
  const sent = wrote.value;
  const part = typeof sent === "string" ? null : sent;
  // What was posted is read whether or not the rest was: wake its reader either way.
  console.log(
    renderSent(
      plan,
      part?.sent ?? (sent as string),
      resolved === null ? null : wake(resolved, plan),
    ),
  );
  if (part === null) return SEND_EXIT.SENT;
  console.error(
    shown(
      `jig send: partly sent: ${part.unsent}; run the same command with --dry-run again, which lists what is still open, and send what it prints`,
    ),
  );
  return SEND_EXIT.REFUSED;
}

/**
 * The machine-file path of the repository whose tick reads `plan`, where
 * this machine dispatches it with the stage the tick acts under; `null`
 * when the tick is not the reader or this machine would not act on it.
 */
function dispatchedPath(resolved: ResolvedAddress, plan: Plan): string | null {
  const { tick } = plan;
  const machine = machineFile();
  if (tick === null || !machine.ok || machine.value === null) return null;
  const repo = plan.repo.toLowerCase();
  const paths = new Set(
    resolved.choices.known
      .filter((k) => k.slug?.toLowerCase() === repo)
      .map((k) => k.path),
  );
  return (
    machine.value.repositories.find(
      (r) => paths.has(r.path) && r.stages.includes(tick.stage),
    )?.path ?? null
  );
}

/** The name a wake `jig send` asks for carries, which the woken tick records as what started it. */
const SEND_REQUESTER = "wake:send";

/** Wake the tick that reads what `plan` wrote: the tick it woke, for the reader line, or `null` when it woke none. */
function wake(resolved: ResolvedAddress, plan: Plan): string | null {
  const path = dispatchedPath(resolved, plan);
  if (path === null) return null;
  const woke = wakeTick(
    path,
    `send: ${plan.verb} ${plan.address}`,
    SEND_REQUESTER,
  );
  if (!woke.ok) {
    console.error(
      shown(
        `jig send: the tick was not woken, so ${NEXT_TICK} reads the record: ${woke.failure.reason}`,
      ),
    );
    return null;
  }
  const when =
    woke.value === "now"
      ? "now"
      : "to start when idle, at least a minute after the last start";
  return `the dispatcher's tick for ${plan.repo}, woken ${when}`;
}
