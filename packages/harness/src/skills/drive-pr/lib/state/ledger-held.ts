/** A ledger's held items, as a clone that resumes the drive takes them. */
import { isFixDependentOutcome } from "../../../../../../../plugin/shared/drive/outcome.ts";
import type { LedgerHeld } from "./ledger-shapes.ts";
import type { HeldItem } from "./schema.ts";

/** A ledger's held items that carry what a held item needs. */
export function heldFromLedger(held: readonly LedgerHeld[]): {
  held: HeldItem[];
  dropped: string[];
} {
  const out: HeldItem[] = [];
  const dropped: string[] = [];
  for (const h of held) {
    const answerless = h.kind === "finding" && (h.reason ?? "") === "";
    if (
      h.outcome === undefined ||
      answerless ||
      (h.kind === "thread" && !isFixDependentOutcome(h.outcome))
    ) {
      dropped.push(h.key);
      continue;
    }
    out.push({
      key: h.key,
      kind: h.kind,
      outcome: h.outcome,
      round: h.round,
      actor: h.actor,
      ...(h.commentUrl === undefined ? {} : { commentUrl: h.commentUrl }),
      ...(h.reason === undefined ? {} : { reason: h.reason }),
      ...(h.verifiedSha === undefined ? {} : { verifiedSha: h.verifiedSha }),
    });
  }
  return { held: out, dropped };
}
