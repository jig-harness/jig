/** Read a parked drive's answers into the dispatcher's report shape. */
import {
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../shared/trusted-authors.ts";
import {
  candidateParkComment,
  parkAnswers,
  threadComments,
  type ThreadComments,
} from "../../../skills/drive-pr/scripts/lib/driver/park-answers.ts";
import {
  answeredChoice,
  answerKeepsStopped,
} from "../../../skills/drive-pr/scripts/lib/driver/circuit-park.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import {
  receiptsFor,
  type ResolutionReceipt,
} from "../../../skills/drive-pr/scripts/lib/state/resolution-receipt.ts";
import { framedDecisionLines } from "../../../skills/drive-pr/scripts/lib/state/park-frame.ts";
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { CUT_AT_BOUND, ended, secondsLeft, type TickBound } from "./bounded.ts";
import { keptParkThreads } from "./park-threads.ts";
import { combinedFailure, readFailureOf } from "../read-failures.ts";
import type { AnsweredPark, ReadFailure, WaitingPark } from "../types.ts";
import { answerView } from "../../../shared/decision-card.ts";
import type { Classified } from "./ledgers.ts";

/** What answers a park's items, when the ledger stopped `HITL_PARKED`; where they did not read, the failed calls' class. */
export type ParkReading =
  | {
      answered: number;
      /** The answered items, with the answers that settled each. */
      answeredParks?: AnsweredPark[];
      waiting: string[];
      parks?: WaitingPark[];
      disputed?: string[];
      /** A circuit park (`divergence-stop`, `round-ceiling`) a person answered with anything but the option that drives on: the drive stays stopped for them, as the driver's re-arm would record it. */
      circuitStop?: { key: string; choice: string };
      /** A receipt synthesized from an answer that intentionally leaves a circuit park stopped. */
      observedReceipts?: ResolutionReceipt[];
    }
  | { unreadable: string; failure?: ReadFailure };

function hubThreadsFor(
  ledger: Ledger,
  freshThreadState: boolean,
  hub?: {
    threads?: ReadonlyMap<string, ThreadComments> | undefined;
  },
): ReadonlyMap<string, ThreadComments> | undefined {
  if (freshThreadState || !ledger.parked.some((p) => p.kind === "thread"))
    return undefined;
  return hub?.threads;
}

export async function readPark(
  pr: number,
  ledger: Ledger,
  slug: string,
  listing: readonly unknown[] | undefined,
  loaders: Parameters<typeof parkAnswers>[4] = {},
  bound?: TickBound,
  freshThreadState = false,
  hub?: {
    threads?: ReadonlyMap<string, ThreadComments> | undefined;
    login?: string | null | undefined;
  },
): Promise<ParkReading | undefined> {
  if (
    ledger.driver.state !== "stopped" ||
    ledger.driver.exit !== DRIVE_EXIT.HITL_PARKED
  )
    return undefined;
  // A thread whose read failed is kept with the failed call's class, which decides whether the tick waits it out.
  const failures = new Map<string, ReadFailure | undefined>();
  const hubThreads = hubThreadsFor(ledger, freshThreadState, hub);
  const needsForgeThread = ledger.parked.some(
    (p) => p.kind === "thread" && hubThreads?.get(p.key) === undefined,
  );
  const kept =
    !freshThreadState &&
    loaders.threadComments === undefined &&
    needsForgeThread
      ? await keptParkThreads(slug, pr, bound)
      : null;
  const left = secondsLeft(bound);
  const credentialOptions = {
    ...(left === undefined ? {} : { timeoutSec: left }),
    ...(bound === undefined ? {} : { signal: bound.signal }),
  };
  const authorTrust = repositoryAuthorTrust(slug, credentialOptions);
  let viewer: Promise<string | null> | undefined =
    hub?.login === undefined ? undefined : Promise.resolve(hub.login);
  const verifyCandidates = async (
    key: string,
    comments: ThreadComments["comments"],
  ) => {
    const items = ledger.parked.filter(
      (p) => p.kind === "thread" && p.key === key,
    );
    const needed = comments.some((comment) =>
      candidateParkComment(items, comment, "thread"),
    );
    if (!needed) return comments;
    viewer ??= readGitHubRepositoryLogin(slug, credentialOptions);
    const self = await viewer;
    return Promise.all(
      comments.map(async (comment) =>
        !candidateParkComment(items, comment, "thread")
          ? comment
          : {
              ...comment,
              authorRepositoryWriter: await authorTrust(
                comment.author,
                comment.association,
                self,
              ),
            },
      ),
    );
  };
  const found = await parkAnswers(pr, ledger.parked, slug, listing, {
    acceptResolvedThreads: freshThreadState,
    ...(hub?.login === undefined ? {} : { login: hub.login }),
    trust: authorTrust,
    // No thread is read once the tick's bound has ended; one in flight gets only the time the bound has left.
    threadComments: async (key) => {
      if (ended(bound)) {
        failures.set(key, CUT_AT_BOUND);
        return null;
      }
      const served = hubThreads?.get(key);
      if (served !== undefined)
        return {
          ...served,
          comments: await verifyCandidates(key, served.comments),
        };
      const held = kept?.held(key) ?? null;
      if (held !== null) {
        return {
          comments: await verifyCandidates(key, held),
          isResolved: false,
        };
      }
      const read = await threadComments(
        key,
        secondsLeft(bound),
        (f) => failures.set(key, readFailureOf(f)),
        slug,
      );
      if (read !== null) kept?.keep(key, read.comments);
      return read;
    },
    ...loaders,
  });
  kept?.save();
  if (!("unreadable" in found) && found.unread.length > 0)
    return unreadReading(found.unread, failures);
  if ("unreadable" in found) return found;
  const stops = found.answered.filter(answerKeepsStopped);
  const stop = stops[0];
  const observedReceipts = observedReceiptsOf(ledger, stops);
  return {
    ...(stop === undefined
      ? {}
      : { circuitStop: { key: stop.key, choice: answeredChoice(stop) } }),
    ...(observedReceipts.length === 0 ? {} : { observedReceipts }),
    answered: found.answered.length,
    ...(found.answered.length === 0
      ? {}
      : {
          answeredParks: found.answered.map((v) => answeredPark(ledger, v)),
        }),
    disputed: found.disputed.map((d) => `${d.item.kind} ${d.item.key}`),
    waiting: found.waiting.map((p) => `${p.kind} ${p.key}`),
    parks: found.waiting.map((p) => waitingPark(found, p)),
  };
}

type Found = Exclude<
  Awaited<ReturnType<typeof parkAnswers>>,
  { unreadable: string }
>;

/** An answered item as the line keeps it: its occurrence from the ledger's park, and its answers without their bodies. */
function answeredPark(
  ledger: Ledger,
  verdict: Found["answered"][number],
): AnsweredPark {
  const park = ledger.parked.find((p) => p.key === verdict.key);
  return {
    key: verdict.key,
    ...(park?.digest === undefined ? {} : { digest: park.digest }),
    ...(park?.at === undefined ? {} : { parkedAt: park.at }),
    answers: verdict.answers.map(answerView),
  };
}

function unreadReading(
  unread: Found["unread"],
  failures: Map<string, ReadFailure | undefined>,
): ParkReading {
  // A park with no time is also an unclassified defect beside its thread's failed call, so a class that waiting does not clear still wins over it.
  const reads = unread.flatMap((p) =>
    p.at === undefined
      ? [failures.get(p.key), undefined]
      : [failures.get(p.key)],
  );
  // An absence beside a read of another class does not compete with it: that read decides the class and its waiting policy.
  const allAbsent = reads.every((f) => f?.class === "not-found");
  const combined = combinedFailure(
    allAbsent ? reads : reads.filter((f) => f?.class !== "not-found"),
  );
  // An absence is an answer only when every unread read was one: a read with no class, or of another class, still fails the turn.
  const failure =
    combined !== undefined && allAbsent
      ? { ...combined, absence: true as const }
      : combined;
  return {
    unreadable: unread.map((p) => `${p.kind} ${p.key}`).join(", "),
    ...(failure === undefined ? {} : { failure }),
  };
}

function observedReceiptsOf(
  ledger: Ledger,
  stops: Found["answered"],
): ResolutionReceipt[] {
  return stops.flatMap((stopped) => {
    const resolvedAt = stopped.answers.reduce(
      (latest, answer) =>
        latest === undefined || answer.at.localeCompare(latest) > 0
          ? answer.at
          : latest,
      undefined as string | undefined,
    );
    return receiptsFor(ledger.parked, [stopped], resolvedAt ?? "");
  });
}

function waitingPark(found: Found, p: Found["waiting"][number]): WaitingPark {
  const disputed = found.disputed.find((d) => d.item.key === p.key);
  const stale = found.stale.find((d) => d.item.key === p.key);
  const answers = found.responses.find((d) => d.item.key === p.key);
  return {
    ...(p.person === undefined ? {} : { person: p.person }),
    key: p.key,
    kind: p.kind,
    ...(p.digest === undefined ? {} : { digest: p.digest }),
    ...(p.at === undefined ? {} : { parkedAt: p.at }),
    ...(stale === undefined ? {} : { stale: stale.answers }),
    lines: framedDecisionLines(p),
    reason: p.reason,
    ...(p.decision === undefined ? {} : { decision: p.decision }),
    ...(disputed === undefined ? {} : { disputed: disputed.answers }),
    ...(answers === undefined ? {} : { answers: answers.answers }),
  };
}

/**
 * A park every item of which is answered: re-armable, unless a person
 * answered a circuit park with anything but the option that drives on, which
 * keeps the drive stopped for them as the driver's re-arm would.
 */
export function answeredParkClass(
  park: Exclude<ParkReading, { unreadable: string }>,
): Classified {
  const stop = park.circuitStop;
  return stop === undefined
    ? {
        class: "re-armable",
        why: `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), every parked item answered (${park.answered}): re-arm on any account`,
      }
    : {
        class: "stopped-by-person",
        why: `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), every parked item answered, and a person answered the ${stop.key} park with ${stop.choice}: the drive stays stopped for them until a person arms it with --past-ceiling`,
      };
}
