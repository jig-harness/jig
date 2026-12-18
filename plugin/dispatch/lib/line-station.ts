/**
 * The framed decision a need other than a drive's park carries on the line:
 * the one its pass recorded with its result (`framed-result.ts`), else the
 * one the tick frames from the facts its action holds
 * (`shared/decisions/station.ts`), and where a person answers it.
 *
 * A cause the tick has no step for beside leaving it (a double claim, an
 * unanswered nudge, an item assigned by someone who cannot write) carries
 * none, and keeps its free text.
 */
import type { LineDecision, NeedCause } from "./dashboard-contract.ts";
import { decisionOf } from "./line-decision.ts";
import { groupTags } from "./release-groups.ts";
import { dispatcherDecisionDigest } from "../../shared/decisions/station-digest.ts";
import {
  type AnswerStation,
  frameStationDecision,
  type StationAnswer,
  type StationDecision,
  type StationFacts,
  type StationKey,
} from "../../shared/decisions/station.ts";
import {
  LIVENESS_READ_FAILED,
  TAKEOVER_DOCTOR_READ_FAILED,
} from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import type { Action, Evidence } from "./types.ts";

/** What the line knows of a need's repository and target beside its action. */
export interface StationContext {
  slug: string;
  /** The open pull requests that carry an item; `null` when the tick could not tell. */
  carriedBy(item: string): readonly number[] | null;
  /** Whether the repository's items are the forge's own issues. */
  itemsOnForge: boolean;
  issueRepository?: string;
}

/** The context a repository's line input gives its needs' decisions: the act phase and the line build it alike, so both frame the same decision. */
export function stationContextOf(
  slug: string,
  input:
    | {
        links?:
          | import("../../skills/followup/scripts/lib/work-links.ts").WorkLinks
          | null
          | undefined;
        tracker?: { adapter: string; repository?: string } | null | undefined;
      }
    | undefined,
): StationContext {
  const links = input?.links;
  return {
    slug,
    carriedBy: (item) => {
      if (links == null) return null;
      const prs = links.prsOf(item);
      return prs === null ? null : prs.map((p) => p.number);
    },
    itemsOnForge: input?.tracker?.adapter === "github",
    ...(input?.tracker?.repository === undefined
      ? {}
      : { issueRepository: input.tracker.repository }),
  };
}

function text(evidence: Evidence, field: string): string | null {
  const value = evidence[field];
  return typeof value === "string" && value !== "" ? value : null;
}

function count(evidence: Evidence, field: string): number | null {
  const value = evidence[field];
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

function prOf(target: string): number | null {
  const found = /^PR #(\d+)$/.exec(target);
  return found === null ? null : Number(found[1]);
}

/** A stage's station, as `jig send` addresses it. */
function stationOfStage(stage: string | null): AnswerStation | null {
  if (stage === "rearm" || stage === "takeover") return "drive";
  if (stage === "followup") return "followup";
  if (stage === "pickup") return "pickup";
  return null;
}

type NeedAction = Action & { cause: NeedCause };

function followupFailedFacts(action: NeedAction): StationFacts | null {
  const pr = prOf(action.target);
  const { evidence } = action;
  return pr === null
    ? null
    : {
        kind: "followup-failed",
        pr,
        ...(evidence.retryFollowupNeed === true
          ? { retryFollowupNeed: true }
          : {}),
        record: text(evidence, "record"),
        marker: count(evidence, "marker"),
        question: text(evidence, "question"),
      };
}

function followupStaleFacts(action: NeedAction): StationFacts | null {
  const pr = prOf(action.target);
  const marker = count(action.evidence, "marker");
  return pr === null || marker === null
    ? null
    : {
        kind: "followup-stale",
        pr,
        marker,
        released: count(action.evidence, "released"),
      };
}

function stalledFacts(
  action: NeedAction,
  ctx: StationContext,
): StationFacts | null {
  return prOf(action.target) !== null
    ? null
    : {
        kind: "stalled",
        item: action.target,
        ...(typeof action.evidence.settleNeed === "string"
          ? { settleNeed: action.evidence.settleNeed }
          : {}),
        state: text(action.evidence, "state") ?? "a dispatch state",
        idleSince: text(action.evidence, "idleSince"),
        carriedBy: withLaunchPr(
          ctx.carriedBy(action.target),
          text(action.evidence, "pullRequest"),
        ),
      };
}

/**
 * The open pull requests that carry a stalled or ended pickup's item, with the one its own
 * pickup opened, which the need's evidence names: that pull request holds
 * the item's work even where the line's links do not name it (a drive whose
 * first arm ended without a ledger), so a fresh pickup is not the way on.
 */
function withLaunchPr(
  carriedBy: readonly number[] | null,
  url: string | null,
): readonly number[] | null {
  const number = url === null ? null : /\/pull\/(\d+)$/.exec(url)?.[1];
  if (number == null) return carriedBy;
  const pr = Number(number);
  return carriedBy?.includes(pr) === true
    ? carriedBy
    : [...(carriedBy ?? []), pr];
}

function pickupQuestionFacts(action: NeedAction): StationFacts | null {
  const record = text(action.evidence, "record");
  const question = text(action.evidence, "question");
  return prOf(action.target) !== null || record === null || question === null
    ? null
    : { kind: "pickup-question", item: action.target, record, question };
}

function pickupEndedFacts(
  action: NeedAction,
  ctx: StationContext,
): StationFacts | null {
  const record = text(action.evidence, "record");
  return prOf(action.target) !== null || record === null
    ? null
    : {
        kind: "pickup-ended",
        item: action.target,
        ...(typeof action.evidence.settleNeed === "string"
          ? { settleNeed: action.evidence.settleNeed }
          : {}),
        record,
        ended: text(action.evidence, "ended"),
        unrecordedClaim: text(action.evidence, "unrecordedClaim"),
        carriedBy: withLaunchPr(
          ctx.carriedBy(action.target),
          text(action.evidence, "pullRequest"),
        ),
      };
}

/** How each cause the tick frames reads its facts. */
const FACTS: Partial<
  Record<
    NeedCause,
    (action: NeedAction, ctx: StationContext) => StationFacts | null
  >
> = {
  "followup-failed": followupFailedFacts,
  "release-owed": (action, ctx) => {
    const tags = groupTags(action.evidence);
    const why = text(action.evidence, "noRerun");
    const noRerun = why === null ? {} : { noRerun: why };
    if (tags.length > 0)
      return {
        kind: "release-group",
        repo: ctx.slug,
        tags,
        rerunSpent: action.evidence.rerunSpent === true,
        ...noRerun,
      };
    const tag = text(action.evidence, "tag");
    return tag === null
      ? null
      : {
          kind: "release-owed",
          repo: ctx.slug,
          tag,
          ...(action.evidence.rerunSpent === true ? { rerunSpent: true } : {}),
          ...noRerun,
        };
  },
  "followup-stale": followupStaleFacts,
  stalled: stalledFacts,
  "pickup-question": pickupQuestionFacts,
  "pickup-ended": pickupEndedFacts,
  "busy-holder": (action) => needsPersonFacts(action, null),
  "needs-person": (action) => personFacts(action, prOf(action.target)),
  "stopped-unknown": (action) => personFacts(action, prOf(action.target)),
};

/** The facts the tick frames a need's decision from; `null` for a cause it frames none for. */
function factsOf(action: NeedAction, ctx: StationContext): StationFacts | null {
  const stuck = text(action.evidence, "stuck");
  const record = text(action.evidence, "record");
  // A session already running for the held drive makes clearing refused, so no clear is offered.
  if (
    text(action.evidence, "heldSince") !== null &&
    text(action.evidence, "runningSessions") !== null
  )
    return null;
  if (stuck !== null && record !== null)
    return {
      kind: "launch",
      target: action.target,
      record,
      ...(text(action.evidence, "heldSince") === null ? {} : { held: stuck }),
    };
  return FACTS[action.cause]?.(action, ctx) ?? null;
}

/** A follow-up's need is no drive's: it is framed by what holds it, its workspace's unreportable terminals. */
function personFacts(
  action: Action & { cause: NeedCause },
  pr: number | null,
): StationFacts | null {
  return text(action.evidence, "stage") === "followup"
    ? followupTerminalsFacts(action.evidence, pr)
    : needsPersonFacts(action, pr);
}

/** A follow-up's need is held by its workspace's unreportable terminals; `null` when it names no pull request or workspace. */
function followupTerminalsFacts(
  evidence: Evidence,
  pr: number | null,
): StationFacts | null {
  const workspace = text(evidence, "workspace");
  return pr === null || workspace === null
    ? null
    : { kind: "followup-terminals", pr, workspace };
}

function needsPersonFacts(
  action: Action & { cause: NeedCause },
  pr: number | null,
): StationFacts | null {
  const { evidence, target } = action;
  if (evidence.rearmLockUnread === true) return null;
  const holder = text(evidence, "holder");
  const branch = text(evidence, "branch");
  if (holder !== null && branch !== null)
    return { kind: "checkout", target, branch, path: holder };
  // A held drive moves once its hold is settled: re-arming it would be refused.
  if (pr === null || text(evidence, "heldSince") !== null) return null;
  const exit = evidence.exit;
  const readReason = text(evidence, "probeReason");
  const readFailure =
    readReason === null
      ? undefined
      : evidence.probeState === LIVENESS_READ_FAILED
        ? { kind: "pending-pass" as const, reason: readReason }
        : evidence.probeState === TAKEOVER_DOCTOR_READ_FAILED
          ? { kind: "takeover-doctor" as const, reason: readReason }
          : undefined;
  return {
    kind: "drive",
    pr,
    ...(readFailure === undefined ? {} : { readFailure }),
    exit:
      typeof exit === "number" || (typeof exit === "string" && exit !== "")
        ? String(exit)
        : null,
    started: text(evidence, "started"),
    failedRearm: text(evidence, "failedRearm"),
  };
}

/** The station a need's decision is answered through, by its key and the stage its action names. */
function stationOf(
  key: StationKey,
  action: Action,
  stage: string | null,
): AnswerStation {
  if (key === "followup" || key === "terminals") return "followup";
  if (key === "pickup") return "pickup";
  if (key === "drive") return "drive";
  return (
    stationOfStage(stage) ?? (prOf(action.target) === null ? "pickup" : "drive")
  );
}

/** Where a person answers `key` on `action`'s target. */
function answerOf(
  key: StationKey,
  action: Action,
  ctx: StationContext,
  framedBy: StationAnswer["framedBy"],
): StationAnswer {
  const station = stationOf(key, action, text(action.evidence, "stage"));
  const pr = prOf(action.target);
  const address =
    pr === null
      ? `${station}@${ctx.slug}#${action.target.replace(/^#/, "")}`
      : `${station}@${ctx.slug}#${pr}`;
  return {
    station,
    address,
    on: pr !== null ? "pull-request" : ctx.itemsOnForge ? "issue" : "tracker",
    framedBy,
    ...(pr === null && ctx.itemsOnForge
      ? { repository: ctx.issueRepository ?? ctx.slug }
      : {}),
  };
}

/** The key a pass's own decision is answered by: its stage's. */
function sessionKey(cause: NeedCause): StationKey | null {
  if (cause === "followup-failed") return "followup";
  if (cause === "pickup-question") return "pickup";
  return null;
}

/** What the tick read and did for `decision`, when it read its answers this tick for the same framing. */
function answeredOf(
  action: Action,
  decision: LineDecision,
): Pick<LineDecision, "answers" | "answerState" | "unread" | "acted"> {
  const answered = action.answered;
  if (answered === undefined || answered.digest !== decision.digest) return {};
  const acted = answered.acted;
  return {
    ...(answered.answers.length === 0 ? {} : { answers: answered.answers }),
    ...(answered.state === undefined ? {} : { answerState: answered.state }),
    ...(answered.unread === undefined ? {} : { unread: answered.unread }),
    ...(acted === undefined
      ? {}
      : {
          acted: {
            answer: acted.answer,
            option: acted.option,
            author: acted.author,
            ...(acted.authenticatedBy === undefined
              ? {}
              : { authenticatedBy: acted.authenticatedBy }),
            outcome: acted.outcome,
            detail: acted.detail,
          },
        }),
  };
}

/**
 * The decision `action`'s need carries, as the line shows it, with the
 * answers the tick read for it, and where it is answered; `null` when it
 * carries none.
 */
export function stationDecision(
  action: Action & { cause: NeedCause },
  ctx: StationContext,
): LineDecision | null {
  const decision = framedDecision(action, ctx);
  return decision === null
    ? null
    : { ...decision, ...answeredOf(action, decision) };
}

function framedDecision(
  action: Action & { cause: NeedCause },
  ctx: StationContext,
): LineDecision | null {
  const own = sessionKey(action.cause);
  if (own !== null && action.framed !== undefined)
    return {
      ...decisionOf({
        key: own,
        kind: "finding",
        decision: action.framed.decision,
        digest: action.framed.digest,
        parkedAt: action.framed.at,
        lines: [],
      }),
      answer: answerOf(own, action, ctx, "session"),
    };
  const facts = factsOf(action, ctx);
  if (facts === null) return null;
  const framed: StationDecision = frameStationDecision(facts);
  return {
    ...decisionOf({
      key: framed.key,
      kind: "finding",
      decision: framed.decision,
      digest: dispatcherDecisionDigest(framed),
      lines: [],
    }),
    answer: answerOf(framed.key, action, ctx, "dispatcher"),
  };
}
