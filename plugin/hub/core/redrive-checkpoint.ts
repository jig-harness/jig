/**
 * What the redrive job (`redrive.ts`) keeps between runs, so a scan that
 * stops early loses nothing it learned: the failures not yet asked for, what
 * it has asked for of each delivery, and where its older pages resume.
 */

/** What the window holds of one GUID: its newest attempt's id, whether that failed, the ids of its redeliveries, its original time, its newest attempt's time, whether its original attempt was read and its installation. */
export type Seen = readonly [
  id: string,
  failed: boolean,
  redeliveryIds: readonly string[],
  originalAt: number | null,
  newestAt: number,
  originalRead: boolean,
  installation: number | null,
];

/** A delivery to ask for: the failed attempt's id, its GUID, its original time, that attempt's time, the redeliveries read and its installation. */
export type Ask = readonly [
  id: string,
  guid: string,
  originalAt: number,
  attemptAt: number,
  redeliveryIds: readonly string[],
  installation: number | null,
];

/** What the job has asked for of one GUID: its redeliveries so far, its original time, and the time and id of the attempt last asked about. */
export type Asked = readonly [
  redeliveries: number,
  originalAt: number,
  attemptAt: number,
  attemptId: string,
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

/** How far a time-based GUID may date a delivery before the log does. */
const GUID_SKEW_MS = 60_000;

/** `record[key]` when it is the record's own: a GUID may name a prototype's member. */
export function own<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether the attempt `id`, delivered at `at`, is newer than what was asked of its GUID: attempts can share a time, so one at the same time is told apart by its id. */
export function notYetAsked(
  asked: Asked | undefined,
  id: string,
  at: number,
): boolean {
  if (asked === undefined) return true;
  const [, , askedAt, askedId] = asked;
  return at > askedAt || (at === askedAt && id !== askedId);
}

/**
 * Both views of the window, one entry a GUID: the later attempt speaks for
 * it, keeping either view's original time and the redeliveries of both.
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
      [...new Set([...newer[2], ...older[2]])],
      newer[3] ?? older[3],
      newer[4],
      newer[5] || older[5],
      newer[6] ?? older[6],
    ]);
  }
  return Object.fromEntries(merged);
}

/**
 * The failures an unfinished run leaves: those it had read and those it had
 * yet to ask for. None keeps that its original attempt was read: attempts
 * made since may lie between it and what the next scan reads.
 */
export function unfinishedWork(
  carried: Readonly<Record<string, Seen>>,
  seen: Readonly<Record<string, Seen>>,
  pending: readonly Ask[],
): Record<string, Seen> {
  const waiting = Object.fromEntries(
    pending.map(
      ([id, guid, originalAt, attemptAt, redeliveryIds, installation]) => [
        guid,
        [
          id,
          true,
          redeliveryIds,
          originalAt,
          attemptAt,
          false,
          installation,
        ] satisfies Seen,
      ],
    ),
  );
  return Object.fromEntries(
    Object.entries(mergeSeen(mergeSeen(carried, waiting), seen))
      .filter(([, [, failedLast]]) => failedLast)
      .map(
        ([guid, [id, failed, ids, originalAt, newestAt, , installation]]) => [
          guid,
          [id, failed, ids, originalAt, newestAt, false, installation],
        ],
      ),
  );
}

/**
 * `resume` with its head moved down past the originals of the carried
 * deliveries it would skip. A scan that keeps stopping early keeps its
 * resume, and each of them waits until the current scan reads its original.
 */
export function coverOriginals(
  resume: Resume | null,
  carried: Readonly<Record<string, Seen>>,
  asked: Readonly<Record<string, Asked>>,
): Resume | null {
  if (resume === null) return null;
  const head = Object.entries(carried).reduce(
    (least, [guid, [, , , originalAt]]) => {
      const at = originalAt ?? own(asked, guid)?.[1];
      return at === undefined || at < resume.tail - GUID_SKEW_MS
        ? least
        : Math.min(least, Math.max(at, resume.tail));
    },
    resume.head,
  );
  return { ...resume, head };
}

/**
 * Where a scan goes after a page: its next page, or, once it reads past the
 * newest attempt an earlier scan read, the older pages that scan did not.
 * Attempts can share a time, so reaching that time is not past it.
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
  return resume !== null && oldest !== null && oldest < resume.head
    ? { next: resume.path, oldest: resume.tail, resume: null }
    : { next, oldest, resume };
}
