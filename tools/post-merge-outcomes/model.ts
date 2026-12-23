/**
 * One merged change, the history it came from and the optional attributes a
 * repository supplies. A missing collected field is unknown; `0`, `false`, `[]`
 * and `null` are collected values and never mean missing.
 */

export const ATTRIBUTE_KEYS = [
  "kindOfWork",
  "reviewRounds",
  "reviewConverged",
  "checksState",
  "model",
  "account",
  "mergedBy",
] as const;

export type AttributeKey = (typeof ATTRIBUTE_KEYS)[number];

export interface Attributes {
  kindOfWork?: string;
  reviewRounds?: number;
  reviewConverged?: boolean;
  checksState?: string;
  model?: string;
  account?: string;
  mergedBy?: string;
}

export const ATTRIBUTE_LABELS: Record<AttributeKey, string> = {
  kindOfWork: "kind of work",
  reviewRounds: "review rounds",
  reviewConverged: "review loop converged at the merge",
  checksState: "required checks at the merge",
  model: "model that wrote the change",
  account: "account that wrote the change",
  mergedBy: "who merged it",
};

/**
 * A line's identity for tracing: its text without whitespace, so a
 * whitespace-only edit is no revision and blank lines carry no identity.
 * `null` marks a blank line.
 */
export function lineKey(line: string): bigint | null {
  const text = line.replace(/\s+/g, "");
  return text === "" ? null : Bun.hash(text);
}

export interface ChangeEdit {
  path: string;
  added: bigint[];
  removed: bigint[];
}

/** A synthetic edit a scenario writes in readable text. */
export function edit(
  path: string,
  removed: readonly string[],
  added: readonly string[],
): ChangeEdit {
  const keys = (lines: readonly string[]) =>
    lines.flatMap((line) => {
      const key = lineKey(line);
      return key === null ? [] : [key];
    });
  return { path, added: keys(added), removed: keys(removed) };
}

export interface Change {
  id: string;
  mergeCommit: string;
  /** Every commit in the merged unit (a rebase merge has several). */
  commits?: string[];
  mergedAt: number;
  author: string;
  mapping: "squash" | "merge" | "rebase";
  subject: string;
  /**
   * Collected edits, hashed by non-whitespace line text. Missing means the
   * lines were not collected: what touches them is unknown, never zero.
   */
  edits?: ChangeEdit[];
  /** A change this one says it reverts (id or commit prefix). */
  reverts?: string;
  /** A change this one says is the origin of the defect it repairs. */
  repairs?: string;
  /** A change whose deferred review finding this one settles. */
  plannedFollowUp?: string;
  mechanical?: boolean;
  commitType?: string;
  labels?: string[];
  attributes?: Attributes;
}

export interface History {
  repository: string;
  branch: string;
  cut: number;
  changes: Change[];
  /** Patterns the repository's own files declare (e.g. `.gitattributes`). */
  declaredLeftOutPaths?: string[];
}

/** `#42`, `42` and `pr#42` name the same pull request identity. */
export function normalizeTarget(raw: string): string {
  const trimmed = raw.trim();
  const noHash = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^\d+$/.test(noHash)) return `pr#${noHash}`;
  if (/^pr#?\d+$/i.test(trimmed)) return `pr#${trimmed.replace(/^pr#?/i, "")}`;
  return trimmed;
}
