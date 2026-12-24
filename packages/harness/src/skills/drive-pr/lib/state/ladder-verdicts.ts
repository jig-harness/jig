/** Per-finding decline-ladder evidence, scoped to the current review round. */
import {
  isVerdict,
  type RecordedLadderVerdict,
} from "./ladder-verdict-model.ts";
import {
  type GroundStatus,
  isGroundStatus,
  isSevereSeverity,
} from "../../../../../../../plugin/shared/drive/finding-grounds.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import { reviewRound } from "./review-rounds.ts";
import type { DriveState } from "./schema.ts";
import type { StateStore } from "./store.ts";

/** Record the ladder's measured round, refusing a result from a different round. */
export async function recordLadderVerdict(
  store: StateStore,
  raw: string,
): Promise<number> {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    fail(2, "record-ladder: expected JSON {key, stance, round}");
  }
  if (!isVerdict(input))
    fail(
      2,
      "record-ladder: expected one key, accepted|declined stance and a nonnegative round",
    );
  const verdict = input;
  await store.update((state) => {
    if (
      verdict.round !==
      Math.max(state.rounds, reviewRound(store, String(state.pr)))
    )
      fail(
        2,
        "record-ladder: the review round changed; run triage-ladder.ts again",
      );
    return {
      ...state,
      ladderVerdicts: [
        ...(state.ladderVerdicts ?? []).filter((v) => v.key !== verdict.key),
        verdict,
      ],
    };
  });
  return 0;
}

interface GroundsJudgment {
  key: string;
  severity: "high" | "blocker";
  grounds: GroundStatus;
}

function isGroundsJudgment(value: unknown): value is GroundsJudgment {
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    typeof value.key === "string" &&
    value.key !== "" &&
    !/[\r\n]/.test(value.key) &&
    typeof value.severity === "string" &&
    isSevereSeverity(value.severity) &&
    isGroundStatus(value.grounds)
  );
}

/** `verdict` with the pass's judgment beside it; its stance and round stay. */
function withJudgment(
  verdict: RecordedLadderVerdict,
  { severity, grounds }: GroundsJudgment,
): RecordedLadderVerdict {
  const { grounds: _automatic, loweredStance, ...rest } = verdict;
  const comparable = grounds === "absent" && verdict.severity === severity;
  return {
    ...rest,
    severity,
    passGrounds: grounds,
    ...(comparable && loweredStance !== undefined ? { loweredStance } : {}),
  };
}

/**
 * Record the pass's grounds judgment of a severe finding whatever its
 * disposition. A verdict the ladder gave this round keeps its stance; a finding
 * without one gets an observation, which never admits a hold and replaces an
 * earlier round's verdict, whose stance is no answer to this judgment.
 */
export async function recordGrounds(
  store: StateStore,
  raw: string,
): Promise<number> {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    input = undefined;
  }
  if (!isGroundsJudgment(input))
    fail(
      2,
      "record-grounds: expected JSON {key, severity: high|blocker, grounds: present|absent|unreadable}",
    );
  const judgment = input;
  await store.update((state) => {
    const verdicts = state.ladderVerdicts ?? [];
    const round = Math.max(state.rounds, reviewRound(store, String(state.pr)));
    const verdict = verdicts.find(
      (v) => v.key === judgment.key && v.round === round,
    ) ?? { key: judgment.key, stance: "declined", observed: true, round };
    return {
      ...state,
      ladderVerdicts: [
        ...verdicts.filter((v) => v.key !== judgment.key),
        withJudgment(verdict, judgment),
      ],
    };
  });
  return 0;
}

/** Accepted holds need an accepting ladder result for this key and round. */
export function assertLadderAccepted(state: DriveState, key: string): void {
  const verdict = state.ladderVerdicts?.find(
    (v) => v.key === key && v.round === state.rounds,
  );
  if (verdict?.stance !== "accepted")
    fail(
      2,
      `hold: no accepted decline-ladder verdict for '${key}' in round ${state.rounds}; run triage-ladder.ts --pr ${state.pr} --key '${key}' before implementing the finding`,
    );
}
