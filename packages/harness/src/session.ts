// Scope: one `jig stdio` session: a handshake that proves this is the tested
// set, then at most one work order. Standard output carries frames and
// nothing else; a person reads standard error.
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { attemptsDir } from "./attempts.ts";
import { isManagedClient, pinSessionClients } from "./clients/state.ts";
import { HANDSHAKE_BYTES } from "./frames.ts";
import { type Arrival, Inbox, STOPS } from "./inbox.ts";
import {
  type Installed,
  installationRevision,
  managedProblem,
  type Place,
  readInstalled,
} from "./installed.ts";
import { settleLeftovers } from "./leftovers.ts";
import { operationProblem, PROTOCOL } from "./manifest.ts";
import { isOrder, ORDER_KINDS } from "./orders.ts";
import {
  type Handshake,
  type Incoming,
  type Order,
  readIncoming,
  replyBody,
} from "./protocol.ts";
import {
  EXIT,
  exitCodeOf,
  guidance,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { takeStdout, type WriteFrame } from "./stdout.ts";
import { runOrder } from "./work.ts";

const say = (line: string): void => {
  process.stderr.write(`jig: ${line}\n`);
};

/** The first frame must come this soon. */
const HANDSHAKE_MS = 2_000;

const HANDSHAKE = "harness.handshake";

/** The installed set when it is the one the caller expects, and tested for managed work when that is asked. */
function verifiedSet(
  asked: Handshake["payload"],
  place: Place,
): Outcome<Installed> {
  if (asked.protocolVersion !== PROTOCOL)
    return incompatible(
      `the caller speaks protocol ${asked.protocolVersion}, this harness ${PROTOCOL}`,
    );
  const installed = readInstalled(place);
  if (!installed.ok) return installed;
  const { record, manifest } = installed.value;
  if (asked.expectedManifestDigest !== record.manifest.digest)
    return incompatible("the caller expects another release manifest");
  if (asked.expectedPackageDigest !== record.harness.digest)
    return incompatible("the caller expects another harness build");
  const problem =
    operationProblem(manifest, HANDSHAKE) ??
    (asked.managedMode ? managedProblem(installed.value) : undefined);
  return problem ?? installed;
}

/** What the installed release can be asked to do, by its protocol names. */
const workflowsOf = ({ manifest }: Installed): string[] =>
  Object.entries(ORDER_KINDS).flatMap(([operation, { workflow }]) =>
    manifest.harness.operations.includes(operation) ? [workflow] : [],
  );

/** Answers with the protocol's error envelope and tells the person why; returns the exit code. */
async function fail(
  write: WriteFrame,
  refusal: Refusal,
  replyTo?: string,
): Promise<number> {
  process.stderr.write(guidance(refusal));
  const { code, reason, toolUnavailable, installationTool } = refusal;
  const body = replyBody(HANDSHAKE, "error", replyTo, {
    code,
    reason,
    ...(toolUnavailable
      ? {
          details: {
            toolUnavailable,
            ...(installationTool ? { installationTool } : {}),
          },
        }
      : {}),
  });
  const sent = body.ok ? await write("error", body.value) : body;
  if (!sent.ok)
    process.stderr.write(`jig: the refusal was not sent: ${sent.reason}\n`);
  return exitCodeOf(code);
}

/** The message in an arrival, or why there is none. */
function messageOf(arrival: Arrival | undefined): Outcome<Incoming> {
  if (arrival === undefined)
    return refuse(
      "invalid-request",
      `no handshake came within ${HANDSHAKE_MS} ms`,
    );
  if (arrival.on === "closed" || arrival.on === "stopped")
    return refuse("invalid-request", "the input ended before a handshake");
  return arrival.on === "refused"
    ? arrival.refusal
    : readIncoming(arrival.frame.body);
}

async function shakeHands(
  inbox: Inbox,
  write: WriteFrame,
  place: Place,
): Promise<
  Outcome<{
    installed: Installed;
    asked: Handshake["payload"];
    isManaged: boolean;
  }> & { replyTo?: string }
> {
  const first = messageOf(await inbox.next(HANDSHAKE_MS));
  if (!first.ok) return first;
  const { kind, id } = first.value;
  if (first.value.kind !== HANDSHAKE)
    return {
      ...refuse("invalid-request", `${kind} came before a handshake`),
      replyTo: id,
    };
  const installed = verifiedSet(first.value.payload, place);
  if (!installed.ok) return { ...installed, replyTo: id };
  // Nothing new starts beside what an earlier attempt left.
  const leftover = first.value.payload.managedMode
    ? await settleLeftovers(attemptsDir(place.recordPath), say)
    : undefined;
  if (leftover !== undefined) return { ...leftover, replyTo: id };
  const workflows = workflowsOf(installed.value);
  // A database serves managed pickups only: advertise it for a release that
  // can take them, never merely for one that knows the field.
  const takesTestPostgres =
    first.value.payload.testPostgres &&
    workflows.includes(ORDER_KINDS["pickup.execute"].workflow) &&
    managedProblem(installed.value) === undefined;
  const body = replyBody(HANDSHAKE, HANDSHAKE, id, {
    harnessDigest: installed.value.record.harness.digest,
    protocolVersion: PROTOCOL,
    supportedWorkflows: workflows,
    ready: true,
    // Said only to a caller that asks, for an older one refuses the field.
    ...(first.value.payload.questions ? { questions: true } : {}),
    ...(first.value.payload.followupQuestions
      ? { followupQuestions: true }
      : {}),
    ...(first.value.payload.authorTrust ? { authorTrust: true } : {}),
    ...(takesTestPostgres ? { testPostgres: true } : {}),
  });
  if (!body.ok) return body;
  const sent = await write(HANDSHAKE, body.value);
  return sent.ok
    ? ok({
        installed: installed.value,
        asked: first.value.payload,
        isManaged: first.value.payload.managedMode,
      })
    : sent;
}

/** Re-reads `installation.json` at the attempt boundary without turning plugin drift into a session-level error. */
function refreshInstalledAtOrder(
  asked: Handshake["payload"],
  place: Place,
): Outcome<Installed> {
  const installed = readInstalled(place);
  if (!installed.ok) return installed;
  const { record } = installed.value;
  if (asked.expectedManifestDigest !== record.manifest.digest)
    return incompatible("the caller expects another release manifest");
  if (asked.expectedPackageDigest !== record.harness.digest)
    return incompatible("the caller expects another harness build");
  return installed;
}

/**
 * Reads `installation.json`, publishes a durable session pin for its tools,
 * and re-reads `installation.json` to confirm the revision did not switch
 * before the pin became visible to concurrent pruning (Dekker ordering).
 */
function acquirePinnedInstalled(
  shaken: Installed,
  asked: Handshake["payload"],
  place: Place,
): Outcome<{ readonly installed: Installed; readonly release: () => void }> {
  // Nothing removes a client that no update installed: such a host needs no
  // pin, and its order runs what the handshake checked.
  if (!shaken.record.tools.some(isManagedClient))
    return ok({ installed: shaken, release: () => undefined });
  const home = dirname(dirname(place.recordPath));
  for (let attempt = 0; attempt < 3; attempt++) {
    const first = refreshInstalledAtOrder(asked, place);
    if (!first.ok) return first;
    const pinned = pinSessionClients(home, first.value.record.tools);
    if (!pinned.ok) return pinned;
    const second = refreshInstalledAtOrder(asked, place);
    if (!second.ok) {
      pinned.value();
      return second;
    }
    if (
      installationRevision(second.value.record) ===
      installationRevision(first.value.record)
    )
      return ok({ installed: second.value, release: pinned.value });
    pinned.value();
  }
  return refuse(
    "dependency-unavailable",
    "installation record kept changing while pinning the attempt's client version; retry",
  );
}

async function converse(
  inbox: Inbox,
  write: WriteFrame,
  place: Place,
): Promise<number> {
  const shaken = await shakeHands(inbox, write, place);
  if (!shaken.ok) return fail(write, shaken, shaken.replyTo);
  // No limit of its own: the dispatcher owns the session, and closing the input ends it.
  await inbox.arrived();
  const next = inbox.take();
  if (next === undefined || next.on === "closed") return EXIT.done;
  if (next.on === "stopped") return EXIT.ended;
  const message = messageOf(next);
  if (!message.ok) return fail(write, message);
  const order = message.value;
  if (!isOrder(order))
    return order.kind === "worker.cancel"
      ? EXIT.ended
      : fail(
          write,
          refuse("invalid-request", "a session has one handshake"),
          order.id,
        );
  const { asked, installed, isManaged } = shaken.value;
  const pinned = acquirePinnedInstalled(installed, asked, place);
  if (!pinned.ok) return fail(write, pinned, order.id);
  try {
    const end = await runOrder(order, isManaged, {
      installed: pinned.value.installed,
      inbox,
      write,
      root: realpathSync.native(place.caller.cwd),
      attemptsDir: attemptsDir(place.recordPath),
      say,
    });
    if (typeof end !== "number") return fail(write, end.broken, order.id);
    return trailingExit(inbox, order) ?? end;
  } finally {
    pinned.value.release();
  }
}

/**
 * The exit code when the input carried more than the session read: anything
 * but the end of the input, or a late cancel for the attempt just answered,
 * is input no session may carry.
 */
function trailingExit(inbox: Inbox, order: Order): number | undefined {
  for (let left = inbox.take(); left !== undefined; left = inbox.take()) {
    if (left.on === "closed" || left.on === "stopped") continue;
    const problem =
      left.on === "refused" ? left.refusal : extraFrame(left.frame.body, order);
    if (problem === undefined) continue;
    process.stderr.write(guidance(problem));
    return exitCodeOf(problem.code);
  }
  return undefined;
}

/** Why a frame after the answer is not a late cancel for the answered attempt. */
function extraFrame(body: string, order: Order): Refusal | undefined {
  const read = readIncoming(body);
  const isLateCancel =
    read.ok &&
    read.value.kind === "worker.cancel" &&
    read.value.payload.workId === order.payload.workId &&
    read.value.payload.attempt === order.payload.attempt;
  return isLateCancel
    ? undefined
    : refuse("invalid-request", "a frame came after the session's answer");
}

/** Runs the session and returns its exit code. */
export async function stdio(place: Place): Promise<number> {
  const inbox = new Inbox(process.stdin, HANDSHAKE_BYTES);
  const write = takeStdout(inbox.signal);
  try {
    return await converse(inbox, write, place);
  } finally {
    // The process ends right after this: a stop that comes now may not put
    // its own exit code in place of the session's.
    for (const stop of STOPS) process.on(stop, Boolean);
    inbox.close();
  }
}
