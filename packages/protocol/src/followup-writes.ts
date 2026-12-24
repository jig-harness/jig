// Scope: how a host words the tracker writes of a follow-up at the top of its
// result, and how the Hub reads them back. The links reach a person also when
// the follow-up failed after it had written them.

/** The longest summary that a result takes. */
export const RESULT_SUMMARY_LIMIT = 1_024;

/** The most writes that a Work row links. */
export const MAX_FOLLOWUP_WRITES = 8;

export interface FollowupWrite {
  /** What was done, in a word or two. */
  readonly what: string;
  readonly url: string;
}

const WROTE = {
  "create-followup": "Filed",
  comment: "Commented",
  "state-transition": "Closed",
} as const;

/** One line for one write, with its link when the tracker gave one. */
export function writeLine({
  action,
  url,
  parkedIn,
}: {
  readonly action: keyof typeof WROTE;
  readonly url?: string;
  readonly parkedIn?: string;
}): string {
  const what = parkedIn ? `Left open in ${parkedIn}` : WROTE[action];
  return url ? `${what} ${url}` : what;
}

const LINE =
  /^(Filed|Commented|Closed|Left open in \S.{0,99}?)(?: (https?:\/\/\S{1,1000}))?$/;

/** The linked writes that a result begins with. Everything after the first
 * other line is the reason, whatever it looks like. */
export function leadingWrites(summary: string): FollowupWrite[] {
  const writes: FollowupWrite[] = [];
  for (const line of summary.split("\n")) {
    const [found, what, url] = LINE.exec(line.trim()) ?? [];
    if (!found || !what) break;
    if (url && URL.canParse(url)) writes.push({ what, url });
  }
  return writes;
}

/** Each write once, and the latest of them when there are too many. */
export function distinctWrites(
  writes: readonly FollowupWrite[],
): FollowupWrite[] {
  const known = new Map(writes.map((one) => [`${one.what} ${one.url}`, one]));
  return [...known.values()].slice(-MAX_FOLLOWUP_WRITES);
}
