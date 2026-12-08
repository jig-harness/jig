/** A merged pull request and the follow-up markers a tick reads on it. */
import type { TickOutcome } from "../../shared/records/followup-values.ts";
import type { ReadFailure } from "./types.ts";

/** One pull request merged since the follow-up stage's start. */
export interface MergedPr {
  number: number;
  url: string;
  title: string;
  head: string;
  headOid?: string;
  mergeOid?: string;
  mergedAt: string;
  createdAt?: string;
  /** When it last changed, as the listing gives it: a new comment or an edit of one moves it. */
  updatedAt?: string;
  /** Its labels, read only where the repository turns dispatch labels on. */
  labels?: string[];
  /** Its description, read with its labels. */
  body?: string;
}

/** A follow-up marker comment on a merged pull request, as the tick reads it. */
export interface FollowupMarker {
  /** The comment's id: the lower id is the earlier comment. */
  id: number;
  login: string;
  createdAt: string;
  /** Written by the dispatcher's own login or by an owner, member or collaborator. */
  trusted: boolean;
  /**
   * `tick`: posted by a tick, naming its launch record, the host that made
   * it where it says (the dispatcher's digest), and the follow-up's answer
   * once that host wrote it; `manual`: posted by a follow-up a person ran,
   * carrying its own outcome; `unreadable`: a marker whose body this reader
   * cannot read.
   */
  run:
    | {
        kind: "tick";
        record: string;
        host?: string;
        /** Whether that host says it owns the repository. */
        owner?: boolean;
        outcome?: TickOutcome;
        releaseTags?: string[];
      }
    | { kind: "manual"; done: boolean }
    | { kind: "unreadable"; reason: string };
}

/** A merged pull request with its follow-up markers, or why they could not be read. */
export type MarkedPr = MergedPr & {
  /** Where they did not read: why, and the failed call's class where a call failed. */
  markers: FollowupMarker[] | { unreadable: string; failure?: ReadFailure };
};
