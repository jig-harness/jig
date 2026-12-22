// Scope: a request changes only what the person was shown. A release names its
// hold, and a retry and the stop of an attempt name the attempt. One that names
// nothing changes nothing, also when there is only one thing it could mean:
// that one may have come after the person last looked.
import { refuse, type ViewerFailure } from "./ports.ts";
import type { ScopedWork, WorkRequest } from "./work-requests.ts";

/** One hold or stop that a release can name. */
export interface NameableHold {
  /** The form a person can type. */
  readonly shortId: string;
  readonly kind: "hold" | "stop";
  readonly placedBy: "hub" | "administrator" | "viewer";
  readonly placedAtMs?: number;
}

const PLACED_BY: Record<NameableHold["placedBy"], string> = {
  hub: "the Hub",
  administrator: "an administrator",
  viewer: "a person",
};

const holdLine = ({ shortId, kind, placedBy, placedAtMs }: NameableHold) =>
  `${shortId} is a ${kind} by ${PLACED_BY[placedBy]}${
    placedAtMs === undefined
      ? ""
      : `, since ${Temporal.Instant.fromEpochMilliseconds(placedAtMs).toString({ smallestUnit: "minute" })}`
  }`;

function unnamedRelease({ holds }: ScopedWork): ViewerFailure {
  const count = holds.length;
  if (count === 0)
    return {
      ...refuse(
        "stale-revision",
        "This release names no hold, so it lifts nothing. No hold or stop is in force on this work itself. Read the work again.",
      ),
      choices: [],
    };
  return {
    ...refuse(
      "work-stopped",
      `This release names no hold, so it lifts nothing. ${
        count === 1
          ? "1 hold or stop is in force on this work."
          : `${count} holds or stops are in force on this work.`
      } Read the work to see them under holds, and name the one to release as holdId.`,
    ),
    choices: holds.map(holdLine),
  };
}

const unnamedAttempt = (what: string, attempt: number): ViewerFailure => ({
  ...refuse(
    "invalid-request",
    `${what} The newest is attempt ${attempt}. Read the work, and name the attempt you mean as attempt.`,
  ),
  choices: [`attempt:${attempt} is the newest attempt`],
});

/** Why a request that does not say what it was made on changes nothing. */
export function unnamedTarget(
  request: WorkRequest,
  work: ScopedWork,
): ViewerFailure | undefined {
  const { kind, payload } = request;
  if (kind === "work.release" && payload.holdId === undefined)
    return unnamedRelease(work);
  if (
    kind === "work.retry" &&
    payload.attempt === undefined &&
    payload.expectedInboxId === undefined &&
    work.newestAttempt !== null
  )
    return unnamedAttempt(
      "This retry names no attempt, so it starts nothing.",
      work.newestAttempt,
    );
  if (
    kind === "work.stop" &&
    payload.scope === "attempt" &&
    payload.attempt === undefined &&
    work.activeAttempt !== null
  )
    return unnamedAttempt(
      "This stop names no attempt, so it stops nothing.",
      work.activeAttempt,
    );
  return undefined;
}
