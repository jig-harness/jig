// Scope: which of the Hub's source credentials the source itself refuses now.
// Each transport tells its credential's verdict; a refusal lasts until the
// source answers that credential again. Kept in memory: after a restart the
// next answer finds a refusal again, and until then the state is unknown.
// Health and the token alarm read it, so an operator hears of a refused
// credential through the Hub and Web Push, which need nothing from the source
// that refused.
import type { SourceKind } from "@jig/protocol/source-kind";
import type { CredentialVerdict } from "../adapters/sources/http.ts";

/** The sign-ins at Jira that this machine keeps. They are no source that is
 * read: a renewal that works says nothing about the key a site refuses. */
export const JIRA_SIGN_IN = "jira-sign-in";

/** GitHub reads, the registry read for one owner or for all of them through a
 * shared token, a tracker's one key, or the Jira sign-ins. */
export type CredentialSource = SourceKind | "registry" | typeof JIRA_SIGN_IN;

/** A credential's refusal began or ended. It names no token or file. */
export interface CredentialChange {
  readonly source: CredentialSource;
  /** The GitHub owner whose credential it is; null for a shared credential. */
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
  /** Since when GitHub refuses a credential this owner is read with, if it
   * still does. */
  githubSince(ownerId: string): number | undefined;
  /** Whether GitHub has answered both the owner's reads and its registry
   * token since the start: either may be the one refused. */
  githubKnown(ownerId: string): boolean;
  /** Since when a tracker of this kind refuses the Hub's one key for it, or the
   * Jira sign-ins need a person. */
  trackerSince(kind: SourceKind): number | undefined;
  /** Whether that tracker has answered since the start. */
  trackerKnown(kind: SourceKind): boolean;
}

/** What Health and the token alarm read of the refusals. */
export type SourceRefusals = Omit<CredentialRefusals, "of">;

export function createCredentialRefusals({
  nowMs,
  onChange,
}: {
  readonly nowMs: () => number;
  readonly onChange?: ((change: CredentialChange) => void) | undefined;
}): CredentialRefusals {
  const since = new Map<string, number>();
  const heard = new Set<string>();
  const keyOf = (source: SourceKind, ownerId: string | null) =>
    JSON.stringify([source, ownerId]);
  /** The credentials one owner is read with: its own, and a shared registry's. */
  const ownedBy = (ownerId: string) => [
    keyOf("github", ownerId),
    keyOf("registry", ownerId),
    keyOf("registry", null),
  ];
  return {
    of(source, owner) {
      const ownerId = owner ?? null;
      const key = keyOf(source, ownerId);
      return (verdict) => {
        heard.add(key);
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
    githubSince(ownerId) {
      const refused = ownedBy(ownerId).flatMap((key) => since.get(key) ?? []);
      return refused.length === 0 ? undefined : Math.min(...refused);
    },
    githubKnown: (ownerId) =>
      heard.has(keyOf("github", ownerId)) &&
      (heard.has(keyOf("registry", ownerId)) ||
        heard.has(keyOf("registry", null))),
    trackerSince: (kind) => since.get(keyOf(kind, null)),
    trackerKnown: (kind) => heard.has(keyOf(kind, null)),
  };
}
