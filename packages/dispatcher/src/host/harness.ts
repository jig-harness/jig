// Scope: one `jig stdio` session, from the host's side: the handshake that
// proves the installed harness is the one this host was set up for, one order
// with its answer, and the end of everything the session started.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CiProposedReply,
  type CiRepairOrder,
  type ConflictProposedReply,
  type ConflictResolveOrder,
  isCiProposedReply,
  type FollowupExecuteOrder,
  type FollowupProposedReply,
  isConflictProposedReply,
  isErrorEnvelope,
  isFollowupAskedReply,
  isFollowupProposedReply,
  isHarnessHandshakeReply,
  isPickupAskedReply,
  isPickupProposedReply,
  isReviewProposedReply,
  isWorkerEvidenceRefreshRequest,
  isWorkerRefusedReply,
  type PickupAskedReply,
  type PickupExecuteOrder,
  type PickupProposedReply,
  type ErrorEnvelope,
  type ReviewProposedReply,
  type ReviewRespondOrder,
  type WorkerCancelNotice,
  type WorkerRefusedReply,
} from "@jig/protocol/contract";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import {
  type Group,
  nameProcess,
  type ProcessName,
  ProgramFailed,
  StillRunning,
} from "./process.ts";
import { RequestLimited } from "./request-limit.ts";

/** What the harness gets to end its agent after a cancel. */
export const CLEANUP_MS = 15_000;
/** And then to end itself, when asked by a signal. */
const SIGNAL_MS = 5_000;
const HANDSHAKE_MS = 10_000;
const FRAME_LIMIT = 1 << 20;
/** How much of what a harness writes to standard error is held. */
const OUTPUT_LIMIT = 256 << 10;
const CLOSE_MS = 1_000;
/** The exit code of a harness that was killed, as a shell gives it. */
const KILLED = 137;

/** What a person does about a harness that is not the one this host names. */
const UPGRADE =
  "Install the release this host should run with `jig upgrade --release <folder>`, or with `jig install --release <folder> --trust-key <file> --git <absolute path>` and the options of the tested set if the installed one does not verify (plugin/RECORDS.md). A host whose configuration names `installation` then uses it. Any other one needs the digests of that release in its configuration";

export interface HarnessRelease {
  readonly program: string;
  readonly manifestDigest: string;
  readonly packageDigest: string;
  /** The Jig home whose installation record names it. Without one the harness uses the account's own. */
  readonly home?: string;
}

/** What tells the harness which installation it belongs to. */
export const homeOf = ({
  home,
}: Pick<HarnessRelease, "home">): Readonly<Record<string, string>> =>
  home === undefined ? {} : { JIG_HOME: home };

/** A harness, or how to find the one to start at that moment. */
export type HarnessSource = HarnessRelease | (() => Promise<HarnessRelease>);

/** The orders this host gives. */
export type Order = Pick<
  | PickupExecuteOrder
  | ConflictResolveOrder
  | ReviewRespondOrder
  | CiRepairOrder
  | FollowupExecuteOrder,
  "kind" | "payload"
>;
export type Workflow =
  | "pickup"
  | "conflict.resolve"
  | "review.respond"
  | "ci.repair"
  | "followup.execute";
type Attempted = Pick<Order["payload"], "workId" | "attempt">;
export type CancelReason = WorkerCancelNotice["payload"]["reason"];
export type Delivery = Order["payload"]["snapshot"];
export type Proposal = (
  | PickupProposedReply
  | ConflictProposedReply
  | ReviewProposedReply
  | CiProposedReply
  | FollowupProposedReply
)["payload"];

export type Question = PickupAskedReply["payload"]["question"];

/** What came of an order. */
export type Answer =
  | {
      readonly kind: "proposed";
      readonly proposal: Proposal;
    }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly reason: string;
      /** When to try again, if the harness said so. */
      readonly retryAtMs?: number;
      readonly toolUnavailable?: true;
      readonly installationTool?: string;
    }
  /** The agent ended with a question for a person. */
  | { readonly kind: "asked"; readonly question: Question }
  /** The session ended without a word. */
  | { readonly kind: "ended" };

/** How soon a harness asks again for evidence whose reader named no time. */
const ASK_AGAIN_MS = 5_000;
const DAY_MS = 24 * 60 * 60_000;
const askAgainMs = ({ waitMs = ASK_AGAIN_MS }: RequestLimited) =>
  Math.min(DAY_MS, Math.max(0, Math.ceil(waitMs)));

const installationToolName = /^[a-z0-9][a-z0-9-]{0,31}$/;

function toolFailure(frame: WorkerRefusedReply | ErrorEnvelope) {
  const fields = frame.kind === "error" ? frame.payload.details : frame.payload;
  if (fields?.toolUnavailable !== true) return {};
  const tool = fields.installationTool;
  return {
    toolUnavailable: true as const,
    ...(typeof tool === "string" && installationToolName.test(tool)
      ? { installationTool: tool }
      : {}),
  };
}

function refusalOf(
  frame: WorkerRefusedReply | ErrorEnvelope,
): Extract<Answer, { kind: "refused" }> {
  const { payload, meta } = frame;
  const { code, reason } = payload;
  const { serverTimeMs = 0, retryMs = null } = meta ?? {};
  const retryAtMs =
    ("resetsAtMs" in payload ? payload.resetsAtMs : undefined) ??
    (retryMs === null ? undefined : serverTimeMs + retryMs);
  return {
    kind: "refused" as const,
    code,
    reason,
    ...toolFailure(frame),
    ...(retryAtMs === undefined ? {} : { retryAtMs }),
  };
}

function refusesOrder(
  frame: unknown,
  { workId, attempt }: Attempted,
): frame is WorkerRefusedReply {
  return (
    isWorkerRefusedReply(frame) &&
    frame.payload.workId === workId &&
    frame.payload.attempt === attempt
  );
}

const askedReplyIn = (frame: unknown, kind: Order["kind"]) =>
  kind === "followup.execute"
    ? isFollowupAskedReply(frame) && frame
    : isPickupAskedReply(frame) && frame;

/** Only an order that lets its agent ask is answered with a question. */
function asksOn(frame: unknown, { kind, payload }: Order) {
  if (!("mayAsk" in payload) || payload.mayAsk !== true) return undefined;
  const reply = askedReplyIn(frame, kind);
  return reply &&
    reply.payload.workId === payload.workId &&
    reply.payload.attempt === payload.attempt
    ? reply.payload.question
    : undefined;
}

/** The frames of a program's output, one at a time. */
function frameReader(output: NodeJS.ReadableStream) {
  const frames: unknown[] = [];
  let held = "";
  let isOver = false;
  let wake: () => void = () => undefined;
  const finish = () => {
    isOver = true;
    wake();
  };
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    const lines = (held + chunk).split("\n");
    held = lines.pop() ?? "";
    try {
      for (const line of lines) frames.push(JSON.parse(line));
    } catch {
      finish();
    }
    if (held.length > FRAME_LIMIT) finish();
    wake();
  });
  output.on("close", finish);

  /** The next frame, or undefined once the output ended. */
  return async (): Promise<unknown> => {
    while (frames.length === 0 && !isOver) {
      const { promise, resolve } = Promise.withResolvers<void>();
      wake = resolve;
      await promise;
    }
    return frames.shift();
  };
}

let draining: Promise<void> | undefined;
/** Settles when this process can write its standard error again, or when that
 * broke: no program waits for a reader that is gone. All wait for the same. */
function errorsDrained(): Promise<void> {
  const settle = () => {
    draining = undefined;
  };
  draining ??= once(process.stderr, "drain").then(settle, settle);
  return draining;
}

/** Pass a program's standard error on, and keep its end. The program waits
 * while nobody reads this process's own. */
function outputTail(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  let size = 0;
  let isCut = false;
  stream.on("data", (chunk: Buffer) => {
    if (!process.stderr.write(chunk)) {
      stream.pause();
      void errorsDrained().then(() => stream.resume());
    }
    chunks.push(chunk);
    size += chunk.length;
    while (size - (chunks[0]?.length ?? size) > OUTPUT_LIMIT) {
      size -= chunks.shift()?.length ?? 0;
      isCut = true;
    }
  });
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  stream.on("close", () => resolve());
  // A pipe that breaks ends the text and no attempt.
  stream.on("error", () => resolve());
  /** The end of it once the program is gone. A first line that may lack its
   * start is left out, because nobody could tell a secret in it. */
  return async () => {
    await within(closed, CLOSE_MS);
    const text = Buffer.concat(chunks).toString("utf8");
    const line = text.indexOf("\n") + 1;
    return { text: isCut ? (line ? text.slice(line) : "") : text, isCut };
  };
}

/** `promise`, or undefined after `ms`. */
async function within<T>(
  promise: Promise<T>,
  ms: number,
  ending?: AbortSignal,
): Promise<T | undefined> {
  if (ending?.aborted) return undefined;
  const { promise: late, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), ms);
  const stop = () => resolve(undefined);
  ending?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
    ending?.removeEventListener("abort", stop);
  }
}

/** What a lost agent looks like to the harness, which cannot tell the cause. */
const LOST = ["dependency-unavailable", "proposal-mismatch", "internal-defect"];

/** Name the limit that an attempt without a result met. A limit that the agent
 * got over, as when only a test run was killed, changes nothing. */
function nameLimit(answer: Answer, group: Group | undefined): Answer {
  if (answer.kind === "proposed" || answer.kind === "asked") return answer;
  if (answer.kind === "refused" && !LOST.includes(answer.code)) return answer;
  const met = group?.limitMet();
  if (!met) return answer;
  const what =
    met === "memory"
      ? "The agent reached its memory limit"
      : "The agent reached its limit of processes and threads";
  return {
    kind: "refused",
    code: `agent-${met}-limit`,
    reason: answer.kind === "refused" ? `${what}: ${answer.reason}` : what,
  };
}

/** Start the harness in `cwd`. It has no order yet, so it starts nothing.
 * `signIn` is the agent's, which no other program of this host is given. */
export async function startHarness(
  source: HarnessSource,
  cwd: string,
  signIn: Readonly<Record<string, string>> = {},
  apart?: { readonly group: Group; readonly clock: HostClock },
  checkoutGit = "/usr/bin/git",
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const release = typeof source === "function" ? await source() : source;
  const { program } = release;
  const [command = program, ...args] = apart?.group.within(program, [
    "stdio",
  ]) ?? [program, "stdio"];
  const child = spawn(command, args, {
    cwd,
    env: {
      ...process.env,
      ...extraEnv,
      ...signIn,
      ...homeOf(release),
      JIG_CHECKOUT_GIT: checkoutGit,
      JIG_REVIEW_REJECTED: "1",
      ...(apart?.group.agentPath && {
        JIG_ATTEMPT_AGENT_GROUP: apart.group.agentPath,
      }),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const { pid } = child;
  if (pid === undefined) {
    const [error] = (await once(child, "error")) as [Error];
    throw new ProgramFailed(`The harness did not start: ${error.message}`);
  }
  const next = frameReader(child.stdout);
  const output = outputTail(child.stderr);
  const { promise: exited, resolve } = Promise.withResolvers<number | null>();
  child.on("exit", (code) => resolve(code));
  // A harness that is gone says so by its exit.
  child.stdin.on("error", () => undefined);
  const name: ProcessName | undefined = nameProcess(pid);

  function send(kind: string, payload: object, replyTo?: string): string {
    const id = randomId();
    const frame = {
      kind,
      v: 1,
      id,
      ...(replyTo === undefined ? {} : { replyTo }),
      payload,
    };
    child.stdin.write(`${JSON.stringify(frame)}\n`);
    return id;
  }

  const isProposal = (frame: unknown, { kind }: Order) =>
    (kind === "pickup.execute" && isPickupProposedReply(frame)) ||
    (kind === "conflict.resolve" && isConflictProposedReply(frame)) ||
    (kind === "review.respond" && isReviewProposedReply(frame)) ||
    (kind === "ci.repair" && isCiProposedReply(frame)) ||
    (kind === "followup.execute" && isFollowupProposedReply(frame));

  /** Answer the harness's question for what the snapshot says now. */
  async function refreshed(
    { workId, attempt }: Attempted,
    refresh: () => Promise<Delivery>,
    asked: string,
  ) {
    try {
      const snapshot = await refresh();
      send("worker.evidence.updated", { workId, attempt, snapshot }, asked);
    } catch (error) {
      const said = error instanceof Error ? error.message : "unknown";
      const reason = said.slice(0, 256);
      const isStale =
        error instanceof HubRefusal && error.code === "stale-revision";
      send(
        "error",
        {
          code: isStale ? "stale-revision" : "dependency-unavailable",
          reason,
          ...(error instanceof RequestLimited
            ? { retryMs: askAgainMs(error) }
            : {}),
        },
        asked,
      );
    }
  }

  /** What a frame answers to the order, if it answers it. */
  function answerIn(frame: unknown, order: Order): Answer | undefined {
    const { workId, attempt } = order.payload;
    if (isProposal(frame, order)) {
      const { payload } = frame as { payload: Proposal };
      return payload.workId === workId && payload.attempt === attempt
        ? { kind: "proposed", proposal: payload }
        : undefined;
    }
    const question = asksOn(frame, order);
    if (question) return { kind: "asked", question };
    return refusesOrder(frame, order.payload) || isErrorEnvelope(frame)
      ? refusalOf(frame)
      : undefined;
  }

  /** Answer what the harness asks until it answers the order. */
  async function answer(
    order: Order,
    refresh: () => Promise<Delivery>,
  ): Promise<Answer> {
    for (;;) {
      const frame = await next();
      if (frame === undefined) return { kind: "ended" };
      if (isWorkerEvidenceRefreshRequest(frame))
        await refreshed(order.payload, refresh, frame.id);
      const answered = answerIn(frame, order);
      if (answered) return answered;
    }
  }

  type OptionalFeature =
    | "questions"
    | "followupQuestions"
    | "testPostgres"
    | "authorTrust";
  async function greet(
    more: { readonly managedMode: boolean } & Partial<
      Record<OptionalFeature, true>
    > = {
      managedMode: true,
    },
    ending?: AbortSignal,
  ) {
    send("harness.handshake", {
      expectedManifestDigest: release.manifestDigest,
      expectedPackageDigest: release.packageDigest,
      protocolVersion: 1,
      ...more,
    });
    return await within(next(), HANDSHAKE_MS, ending);
  }

  return {
    /** Undefined when this process ended before it could be named. */
    name,

    output,

    /** Whether another release was put in force since this one was looked up, so that it refuses to run and the next start goes well. */
    async isReplaced(): Promise<boolean> {
      if (typeof source !== "function") return false;
      try {
        return (await source()).manifestDigest !== release.manifestDigest;
      } catch (error) {
        if (error instanceof ProgramFailed) return false;
        throw error;
      }
    },

    /** Why this harness may not run the host's orders, or undefined. */
    async handshake(
      workflow: Workflow,
    ): Promise<Extract<Answer, { kind: "refused" }> | undefined> {
      const incompatible = (reason: string) => ({
        kind: "refused" as const,
        code: "version-incompatible",
        reason: `${reason}. ${UPGRADE}`,
      });
      const reply = await greet();
      if (isErrorEnvelope(reply)) {
        const refusal = refusalOf(reply);
        if (refusal.toolUnavailable) return refusal;
        const reason = `${refusal.code}: ${refusal.reason}`;
        return refusal.code === "version-incompatible"
          ? { ...refusal, ...incompatible(reason) }
          : { ...refusal, reason };
      }
      if (!isHarnessHandshakeReply(reply))
        return incompatible("The harness did not answer the handshake");
      const { harnessDigest, supportedWorkflows, ready } = reply.payload;
      if (harnessDigest !== release.packageDigest)
        return incompatible(
          `The harness is ${harnessDigest}, not the expected build`,
        );
      return ready && supportedWorkflows.includes(workflow)
        ? undefined
        : incompatible(`The harness does not take ${workflow} orders`);
    },

    /** An older harness refuses a feature it does not know. */
    async takes(
      feature: OptionalFeature,
      ending?: AbortSignal,
    ): Promise<boolean | undefined> {
      const reply = await greet(
        { managedMode: false, [feature]: true },
        ending,
      );
      if (isHarnessHandshakeReply(reply))
        return reply.payload[feature] === true;
      return isErrorEnvelope(reply) && reply.payload.code === "invalid-request"
        ? false
        : undefined;
    },

    /** Hand over the one order of the session. From here an agent may run. */
    async run(order: Order, refresh: () => Promise<Delivery>): Promise<Answer> {
      send(order.kind, order.payload);
      return nameLimit(await answer(order, refresh), apart?.group);
    },

    /** Ask the harness to end its agent. `end` waits for that. */
    cancel(
      { workId, attempt }: Attempted,
      reason: CancelReason,
      nowMs: number,
    ) {
      send("worker.cancel", {
        workId,
        attempt,
        reason,
        cleanupDeadlineAtMs: nowMs + CLEANUP_MS,
      });
    },

    /** Wait for the session's end, by force if it must be, and return its exit
     * code. The harness exits only after it ended what it started. One that was
     * killed did not, and then only its group can say that nothing still runs. */
    async end(ending?: AbortSignal): Promise<number> {
      child.stdin.end();
      let code =
        ending?.aborted === true
          ? undefined
          : await within(exited, CLEANUP_MS + 1_000);
      if (code === undefined) {
        child.kill("SIGTERM");
        code = await within(exited, SIGNAL_MS, ending);
      }
      if (code === undefined) {
        child.kill("SIGKILL");
        code = await within(exited, SIGNAL_MS);
      }
      await apart?.group.clear(apart.clock);
      if (code === undefined)
        throw new StillRunning(
          "The harness did not exit after SIGKILL, so its agent may still run",
        );
      if (code === null && apart) return KILLED;
      if (code === null)
        throw new StillRunning(
          "The harness was killed, so its agent may still run",
        );
      return code;
    },
  };
}

export type HarnessSession = Awaited<ReturnType<typeof startHarness>>;

/** Whether the pinned harness supports a feature. Undefined if it could not be checked. */
export async function harnessTakes(
  release: HarnessSource,
  feature: Parameters<HarnessSession["takes"]>[0],
  ending?: AbortSignal,
): Promise<boolean | undefined> {
  const scratch = mkdtempSync(join(tmpdir(), "jig-probe-"));
  try {
    const session = await startHarness(release, scratch);
    const takes = await session.takes(feature, ending);
    await session.end(ending);
    return takes;
  } catch (error) {
    if (error instanceof ProgramFailed || error instanceof StillRunning)
      return undefined;
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Starts a harness and greets it. One that another release replaced while it
 * started refuses, and is started once more: it has no order yet, so nothing
 * is lost. `started` is told of each.
 */
export async function startGreeted(
  start: () => Promise<HarnessSession>,
  workflow: Workflow,
  started: (session: HarnessSession) => void = () => undefined,
) {
  for (let isAgain = false; ; isAgain = true) {
    const session = await start();
    started(session);
    const mismatch = await session.handshake(workflow);
    if (!mismatch || isAgain || !(await session.isReplaced()))
      return { session, mismatch };
    await session.end();
  }
}

/** Why the installed harness may not run this host's orders, or undefined. */
export async function incompatibility(
  release: HarnessSource,
  cwd: string,
  workflow: Workflow,
  signIn?: Readonly<Record<string, string>>,
): Promise<Extract<Answer, { kind: "refused" }> | undefined> {
  try {
    const { session, mismatch } = await startGreeted(
      () => startHarness(release, cwd, signIn),
      workflow,
    );
    await session.end();
    return mismatch;
  } catch (error) {
    if (error instanceof ProgramFailed || error instanceof StillRunning)
      return {
        kind: "refused",
        code: "dependency-unavailable",
        reason:
          error instanceof ProgramFailed
            ? error.message
            : "The harness did not end",
      };
    throw error;
  }
}

/** What ends an attempt before its answer, and the first reason it was given. */
export interface Halt {
  readonly signal: AbortSignal;
  readonly stop: (reason: CancelReason) => void;
}

/** Run the order to its answer, or cancel it when the attempt must stop. */
export async function answerOrHalt(
  session: HarnessSession,
  order: Order,
  refresh: () => Promise<Delivery>,
  { signal, stop }: Halt,
  now: () => number,
): Promise<Answer> {
  const { promise: halted, resolve } = Promise.withResolvers<Answer>();
  const cancel = () => {
    session.cancel(order.payload, signal.reason as CancelReason, now());
    // A cancelled harness answers nothing more. Its end is waited for.
    resolve({ kind: "ended" });
  };
  signal.addEventListener("abort", cancel, { once: true });
  // The harness keeps the deadline itself. This is for one that does not.
  const leftMs = order.payload.execution.deadlineAtMs - now() + CLEANUP_MS;
  const late = setTimeout(() => stop("deadline"), leftMs);
  try {
    return await Promise.race([session.run(order, refresh), halted]);
  } finally {
    clearTimeout(late);
    signal.removeEventListener("abort", cancel);
  }
}

/** Whose questions the installed harness lets an agent end with: those of
 * pickups, and then those of follow-ups, which an older one does not know.
 * `isKnown` is false when it could not say it now. */
export async function questionsTaken(
  release: HarnessSource,
  ending?: AbortSignal,
) {
  const words: ("questions" | "followupQuestions")[] = [];
  for (const word of ["questions", "followupQuestions"] as const) {
    const takes = await harnessTakes(release, word, ending);
    if (!takes) return { words, isKnown: takes === false };
    words.push(word);
  }
  return { words, isKnown: true };
}
