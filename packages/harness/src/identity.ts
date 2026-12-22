// Scope: what one path in a worktree looked like when a scan verified it, and
// the comparison that tells whether it still looks the same.
import type { BigIntStats } from "node:fs";

/** What one path looked like when the scan verified it. */
export interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export const identityOf = (stat: BigIntStats): Identity => ({
  dev: stat.dev,
  ino: stat.ino,
  mode: stat.mode,
  size: stat.size,
  mtimeNs: stat.mtimeNs,
  ctimeNs: stat.ctimeNs,
});

export const sameIdentity = (a: Identity, b: Identity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.mode === b.mode &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

/** The identity as one line of text, for a digest. */
export const identityText = (identity: Identity): string =>
  `${identity.dev},${identity.ino},${identity.mode},${identity.size},${identity.mtimeNs},${identity.ctimeNs}`;
