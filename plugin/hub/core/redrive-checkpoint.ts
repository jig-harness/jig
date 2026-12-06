/**
 * What the redrive job (`redrive.ts`) keeps between runs, so a scan that
 * stops early loses nothing it learned: the failures not yet asked for, what
 * it has asked for of each delivery, and where its older pages resume.
 */

/** What the window holds of one GUID: its newest attempt's id, whether that failed, its redeliveries, its oldest attempt's time and its newest's. */
export type Seen = readonly [
  id: string,
  failed: boolean,
  redeliveries: number,
  originalAt: number | null,
  newestAt: number,
];

/** A delivery to ask for: the failed attempt's id, its GUID, its original time, that attempt's time and the redeliveries so far. */
export type Ask = readonly [
  id: string,
  guid: string,
  originalAt: number,
  attemptAt: number,
  redeliveries: number,
];

/** What the job has asked for of one GUID: its redeliveries so far, its original time and the attempt last asked about. */
export type Asked = readonly [
  redeliveries: number,
  originalAt: number,
  attemptAt: number,
];

/**
 * Older pages a scan did not reach: the first unread page, and the newest and
 * oldest attempt times of what is read above it.
 */
export type Resume = {
  readonly path: string;
  readonly head: number;
  readonly tail: number;
};

/** `record[key]` when it is the record's own: a GUID may name a prototype's member. */
export function own<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Both views of the window, one entry a GUID: the later attempt speaks for
 * it, keeping either view's original time and the higher redelivery count.
 */
export function mergeSeen(
  earlier: Readonly<Record<string, Seen>>,
  later: Readonly<Record<string, Seen>>,
): Record<string, Seen> {
  const merged = new Map(Object.entries(earlier));
  for (const [guid, entry] of Object.entries(later)) {
    const known = merged.get(guid);
    if (known === undefined) {
      merged.set(guid, entry);
      continue;
    }
    const [newer, older] =
      entry[4] >= known[4] ? [entry, known] : [known, entry];
    merged.set(guid, [
      newer[0],
      newer[1],
      Math.max(newer[2], older[2]),
      newer[3] ?? older[3],
      newer[4],
    ]);
  }
  return Object.fromEntries(merged);
}

/** The failures an unfinished run leaves: those it had read and those it had yet to ask for. */
export function unfinishedWork(
  carried: Readonly<Record<string, Seen>>,
  seen: Readonly<Record<string, Seen>>,
  pending: readonly Ask[],
): Record<string, Seen> {
  const waiting = Object.fromEntries(
    pending.map(([id, guid, originalAt, attemptAt, redeliveries]) => [
      guid,
      [id, true, redeliveries, originalAt, attemptAt] satisfies Seen,
    ]),
  );
  return Object.fromEntries(
    Object.entries(mergeSeen(mergeSeen(carried, waiting), seen)).filter(
      ([, [, failedLast]]) => failedLast,
    ),
  );
}

/**
 * Where a scan goes after a page: its next page, or, once it reaches what an
 * earlier scan read, the older pages that scan did not.
 */
export function onward(
  resume: Resume | null,
  next: string,
  oldest: number | null,
): {
  readonly next: string;
  readonly oldest: number | null;
  readonly resume: Resume | null;
} {
  return resume !== null && oldest !== null && oldest <= resume.head
    ? { next: resume.path, oldest: resume.tail, resume: null }
    : { next, oldest, resume };
}
