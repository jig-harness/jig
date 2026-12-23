/**
 * A batch issue's KEY and title: the marker a round finds the batch by, and the
 * title a new batch starts with.
 *
 * Everything here is pure — no I/O, no consumer configuration, no tracker
 * client — so it is testable directly and cannot drift against the caller's
 * state.
 *
 * `batchKeyMarker` WRITES the key, `hasBatchKey` READS it, and
 * `leadingKeyLine` bounds where it may be read from. They belong together:
 * splitting them would let the three disagree about where in a description the
 * key lives.
 */

/**
 * The batch's SEED title — display only, NOT the lookup key (that is
 * `batchKeyMarker` below). Written at creation and read by nothing, so a batch
 * may be retitled to say what it contains. While the title WAS the key, exact
 * equality plus create-on-miss meant a rename minted a duplicate, which is
 * both the failure batching exists to eliminate and why trackers accumulate
 * batches titled nothing but their PR number and Type.
 */
export function batchTitle(pr: string, type: string): string {
  return `PR #${pr} ${type} review follow-ups`;
}

/**
 * Is this value safe to embed in `batchKeyMarker`?
 *
 * The key's components are not a pinned taxonomy here: `type` and the
 * repository label come from consumer configuration
 * (`review.taxonomy.types` / `.repos`), so their contents are arbitrary
 * strings. Membership in the declared list says nothing about whether a value
 * fits in a one-line HTML comment. Whitespace undelimits `repo=` from the
 * next field (a newline defeats the whole-line match outright), `-->` closes
 * the marker early, and `<!--` nests.
 *
 * A refusal rather than a sanitiser: a silently rewritten component would key
 * the batch under something no later round reconstructs.
 */
export function isSafeKeyComponent(value: string): boolean {
  return new RegExp(SAFE_KEY_COMPONENT_PATTERN).test(value);
}

/**
 * `isSafeKeyComponent`'s rule as a regular-expression source, shared with the
 * audit skill's configuration schema (`review.repo_label` and the entries of
 * `review.taxonomy.types` / `.repos`), so the auditor flags a declared value
 * this script would refuse before a deferral ever reaches it.
 */
export const SAFE_KEY_COMPONENT_PATTERN = "^[A-Za-z0-9._:@+/-]+$";

/**
 * The cross-round lookup key, as a marker in the batch's DESCRIPTION — the one
 * field this script already authors and appends to. An HTML comment, so it
 * renders invisibly.
 *
 * It carries the repository: consumers share one tracker workspace and
 * pull-request numbers collide across them, so another consumer's batch for
 * the same number and Type does not match, whatever its labels say.
 */
export function batchKeyMarker(
  repoLabel: string,
  pr: string,
  type: string,
): string {
  return `<!-- defer-batch-key: repo=${repoLabel} pr=${pr} type=${type} -->`;
}

/**
 * Does this description carry this batch key?
 *
 * The key is honoured only in its canonical position: the description's
 * first non-blank line, indented by at most three spaces, exactly as
 * `batchKeyMarker` writes it. The server filter this backs is a SUBSTRING
 * match, so any issue merely QUOTING a marker comes back as a candidate:
 * another batch's entry quoting it, or an unrelated issue showing it in a
 * fenced or indented code example. Claiming such an issue would append the
 * finding into it, the destructive direction. A fenced example cannot start
 * on the first line with the marker itself, and four or more leading spaces
 * make the line an indented code block, so neither reads as a key.
 *
 * Exact-case: the marker is machine-written, never typed.
 */
export function hasBatchKey(
  description: string,
  repoLabel: string,
  pr: string,
  type: string,
): boolean {
  return leadingKeyLine(description) === batchKeyMarker(repoLabel, pr, type);
}

/**
 * The description's first non-blank line, with up to three spaces of
 * indentation and trailing whitespace removed, when it has the shape of a
 * batch-key marker; otherwise `null`. The canonical position `hasBatchKey`
 * reads, exposed so a writer can tell a description that has LOST its key
 * from one that carries a DIFFERENT batch's key.
 */
export function leadingKeyLine(description: string): string | null {
  const first = description
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trimEnd();
  if (first === undefined || !/^ {0,3}<!-- defer-batch-key: /.test(first))
    return null;
  return first.trimStart();
}
