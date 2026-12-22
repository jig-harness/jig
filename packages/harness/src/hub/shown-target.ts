// Scope: a command changes only what its person was shown. A release names one
// hold, and a retry and the stop of an attempt name the attempt. A command that
// names none is not sent, because an older Hub would choose for the person. It
// says what there is to name instead.
import { viewerError } from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope, ViewerRowUpdate } from "@jig/protocol/contract";
import { cliRequest, type Invocation } from "./arguments.ts";
import type { HubClient } from "./client.ts";

type Call = Extract<Invocation, { kind: "call" }>;
type Hold = NonNullable<ViewerRowUpdate["holds"]>[number];

interface Refused {
  readonly error: ErrorEnvelope;
  /** What the command could have named, one line for each. */
  readonly lines: readonly string[];
}

const PLACED_BY: Record<Hold["placedBy"], string> = {
  hub: "the Hub",
  administrator: "an administrator",
  viewer: "a person",
};

const since = (atMs: number | undefined): string =>
  atMs === undefined
    ? ""
    : `, since ${Temporal.Instant.fromEpochMilliseconds(atMs).toString({ smallestUnit: "minute" })}`;

const holdLine = ({ holdId, kind, placedBy, placedAtMs }: Hold): string =>
  `  --hold ${holdId}  a ${kind} by ${PLACED_BY[placedBy]}${since(placedAtMs)}`;

/** The work whose hold or attempt the command leaves open. */
function unnamed({ route, request }: Call) {
  // A health check is a plain GET without a message.
  const message = request as { payload: Record<string, unknown> } | undefined;
  if (!message) return undefined;
  const { payload } = message;
  const open =
    (route === "work.release" && payload.holdId === undefined) ||
    (route === "work.retry" &&
      payload.attempt === undefined &&
      payload.expectedInboxId === undefined) ||
    (route === "work.stop" &&
      payload.scope === "attempt" &&
      payload.attempt === undefined);
  return open ? payload.workId : undefined;
}

function unnamedRelease({ holds, blockerKinds = [] }: ViewerRowUpdate) {
  const held =
    blockerKinds.includes("hold") || blockerKinds.includes("stopped");
  if (!holds && held)
    return viewerError(
      "work-stopped",
      "Nothing was released. This Hub is too old to name its holds. Update it first.",
    );
  const count = holds?.length ?? 0;
  if (count === 0)
    return viewerError(
      "stale-revision",
      "Nothing was released. No hold or stop is in force on this work itself.",
    );
  return viewerError(
    "work-stopped",
    `Nothing was released. ${
      count === 1
        ? "1 hold or stop is in force."
        : `${count} holds or stops are in force.`
    } Name the one to release with --hold. jig hub work show lists them under holds.`,
  );
}

function unnamedAttempt(attempt: number | undefined) {
  return viewerError(
    "invalid-request",
    attempt === undefined
      ? "Nothing was requested. This Hub shows no attempt of this work, so there is none to name."
      : `Nothing was requested. The newest attempt is ${attempt}. Name the one you mean with --attempt.`,
  );
}

/** Undefined when the command names what it changes. */
export async function refuseUnnamed(
  call: Call,
  client: HubClient,
): Promise<Refused | undefined> {
  const workId = unnamed(call);
  if (workId === undefined) return undefined;
  const shown = await client.call(
    "work.show",
    cliRequest("work.show", { workId }),
  );
  if (!shown.ok) return { error: shown.error, lines: [] };
  const { row } = shown.reply.payload;
  return call.route === "work.release"
    ? { error: unnamedRelease(row), lines: (row.holds ?? []).map(holdLine) }
    : { error: unnamedAttempt(row.attempt), lines: [] };
}
