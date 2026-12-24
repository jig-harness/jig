// Scope: which of the Hub's source credentials the source itself refuses now.
// Each transport tells its credential's verdict; a refusal lasts until the
// source answers that credential again. Kept in memory: after a restart the
// next read finds a refusal again. Health and the token alarm read it, so an
// operator hears of a refused credential through the Hub and Web Push, which
// need nothing from the source that refused.
import type { CredentialVerdict } from "../adapters/sources/http.ts";

export type CredentialSource = "github" | "linear";

/** A credential's refusal began or ended. It names no token or file. */
export interface CredentialChange {
  readonly source: CredentialSource;
  /** The GitHub owner whose credential it is; null for Linear's one key. */
  readonly ownerId: string | null;
  readonly refused: boolean;
  /** When the refusal began. */
  readonly sinceMs: number;
}

export interface CredentialRefusals {
  /** The verdict sink of one credential's transport. */
  of(
    source: CredentialSource,
    ownerId?: string,
  ): (verdict: CredentialVerdict) => void;
  /** Since when GitHub refuses this owner's credential, if it still does. */
  githubSince(ownerId: string): number | undefined;
}

export function createCredentialRefusals({
  nowMs,
  onChange,
}: {
  readonly nowMs: () => number;
  readonly onChange?: ((change: CredentialChange) => void) | undefined;
}): CredentialRefusals {
  const since = new Map<string, number>();
  const keyOf = (source: CredentialSource, ownerId: string | null) =>
    JSON.stringify([source, ownerId]);
  return {
    of(source, owner) {
      const ownerId = owner ?? null;
      const key = keyOf(source, ownerId);
      return (verdict) => {
        const began = since.get(key);
        if (verdict === "refused" && began === undefined) {
          const sinceMs = nowMs();
          since.set(key, sinceMs);
          onChange?.({ source, ownerId, refused: true, sinceMs });
        } else if (verdict === "accepted" && began !== undefined) {
          since.delete(key);
          onChange?.({ source, ownerId, refused: false, sinceMs: began });
        }
      };
    },
    githubSince: (ownerId) => since.get(keyOf("github", ownerId)),
  };
}
