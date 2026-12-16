/**
 * Compact builders for synthetic evidence records used by tests. Each
 * builder supplies the common defaults so a fixture states only the values
 * that differ.
 */
import type {
  Anchor,
  DiagnosisVerdict,
  EvidenceItem,
  EvidenceKind,
  FindingAppearance,
  IndependentVerdict,
  PatchVerdict,
  Presentation,
} from "./evidence.ts";
import type { Severity } from "./protocol.ts";

export function evidenceItem(
  id: string,
  kind: EvidenceKind,
  summary: string,
  hasProofGap: boolean,
): EvidenceItem {
  return { id, kind, summary, hasProofGap };
}

export function finding(
  id: string,
  revision: string,
  round: number,
  at: string,
  cause: string,
  anchor: Anchor,
  severity: Severity,
  presentation: Presentation,
  proposedPatch: boolean,
  proofGap: boolean,
  claim: string,
  evidence: EvidenceItem[],
): FindingAppearance {
  return {
    id,
    reviewer: "rev-a",
    revision,
    round,
    at,
    cause,
    anchor,
    severity,
    presentation,
    proposedPatch,
    proofGap,
    claim,
    evidence,
  };
}

export function verdict(
  changeId: string,
  cause: string,
  diagnosisVerdict: DiagnosisVerdict,
  patchVerdict: PatchVerdict,
  evidence: string,
  grader: string,
): IndependentVerdict {
  return { changeId, cause, diagnosisVerdict, patchVerdict, evidence, grader };
}
