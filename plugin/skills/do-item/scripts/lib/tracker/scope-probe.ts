/**
 * The tracker's change probe of a served scope (`Tracker.changeProbe`):
 * whether anything a scope serves changed after a time, in one request that
 * asks for one record of each kind, for the dispatcher's change probe
 * between ticks. Its answer never moves a reading's changed-since mark.
 * Linear implements it (`linear-queue.ts`); without it a scope has no probe.
 */

/**
 * What a scope's change probe asks (`changeProbe`): the issues and the
 * comments updated after a time each, among the issues assigned to any of
 * `identities` in this team, those `keys` names and their children.
 */
export interface ScopeChangeQuery {
  /** ISO 8601 times: an issue updated after `issues`, or a comment updated after `comments`, counts. */
  since: { issues: string; comments: string };
  identities: ReadonlyArray<string>;
  keys: ReadonlyArray<string>;
}

/** One record a change probe found: the issue's key and the record's update time. */
export interface ScopeChange {
  key: string;
  updatedAt: string;
}

/** The latest issue and the latest comment updated after the probe's times; `null` where none was. */
export interface ScopeChangeAnswer {
  issue: ScopeChange | null;
  comment: ScopeChange | null;
}

/** One request: the latest issue and comment updated after the query's times. */
export type ScopeChangeProbe = (
  query: ScopeChangeQuery,
  signal?: AbortSignal,
) => Promise<ScopeChangeAnswer>;

/** The part of the tracker port that holds it. */
export interface TrackerScopeProbe {
  /** The dispatcher's change probe of a served scope; optional. */
  changeProbe?: ScopeChangeProbe;
}
