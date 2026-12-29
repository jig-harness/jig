/**
 * A session's Work & round evidence (`LineSession.workEvidence`), composed
 * from the tick's read, its drive and governed tick facts. Pure: it issues
 * no live forge or tracker read (ADR-0021).
 */
import type { LedgerRoundObservation } from "../../skills/drive-pr/scripts/lib/state/ledger-round-evidence.ts";
import type { LineSession } from "./dashboard-contract.ts";
import {
  buildWorkEvidence,
  type AreaRule,
  type FileLineStat,
} from "./dashboard-work-evidence.ts";
import type { ReadRecord } from "./launches.ts";
import type { DrivenPr } from "./types.ts";

/** What `sessionEvidenceOf` reads from a repository's view. */
interface SessionEvidenceView {
  readonly input?:
    | {
        readonly prRoundEvidence?: ReadonlyMap<
          number,
          readonly LedgerRoundObservation[]
        >;
        readonly prFiles?: ReadonlyMap<number, readonly FileLineStat[]>;
        readonly areaRules?: readonly AreaRule[] | null;
      }
    | undefined;
  drive(pr: number | null): DrivenPr | undefined;
}

/** The session facts the caller already resolved for its work evidence. */
interface SessionEvidenceParts {
  readonly agent: {
    readonly state: string;
    readonly since: string | null;
  } | null;
  readonly ledger: Pick<LineSession, "round" | "heartbeat">;
  readonly drifting: string | null;
  readonly waiting: string | null;
}

export function sessionEvidenceOf(
  read: ReadRecord,
  view: SessionEvidenceView | undefined,
  nowIso: string,
  parts: SessionEvidenceParts,
): LineSession["workEvidence"] {
  const { record } = read;
  const pr = record.pr;
  const drive = view?.drive(pr);
  const ledgerRounds =
    pr === null ? undefined : view?.input?.prRoundEvidence?.get(pr);
  const files = pr === null ? undefined : view?.input?.prFiles?.get(pr);
  const areaRules = view?.input?.areaRules;
  return buildWorkEvidence({
    currentRound: parts.ledger.round,
    currentHead: drive?.head ?? null,
    ...(ledgerRounds === undefined ? {} : { ledgerRounds }),
    samples: record.samples ?? [],
    observedAt: parts.ledger.heartbeat ?? nowIso,
    ...(drive?.readFailed === true ? { ledgerUnread: drive.why } : {}),
    createdAt: record.createdAt,
    heartbeat: parts.ledger.heartbeat,
    nowIso,
    waiting: parts.waiting,
    drifting: parts.drifting,
    agentState: parts.agent?.state ?? null,
    agentSince: parts.agent?.since ?? null,
    ...(record.episodes === undefined ? {} : { episodes: record.episodes }),
    ...(files === undefined ? {} : { files }),
    ...(areaRules === undefined ? {} : { areaRules }),
  });
}
