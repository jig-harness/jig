/** The reads that take many epics per request, for `/jig:plan-epic sweep`. */
import type { IssueRelation } from "./relation-port.ts";
import type { FacetReadOptions, PoolIssue } from "./port.ts";

/** What a listing of open epics does not carry of one: its description and its children. */
export interface EpicOutline {
  description: string;
  /** The key of every child, whatever its state. */
  children: string[];
}

/** An issue in pool form with every relation it has, in both directions. */
export interface RelatedIssue extends PoolIssue {
  relations: IssueRelation[];
}

/**
 * Both reads take several issues per request, and both end at the caller's
 * bound: an aborted `signal`, or a `deadline` passed, ends the request in
 * flight, starts no further request or page, and fails the read. A key an
 * answer could not hold whole (it does not exist, or has more children or
 * relations than a page) is absent from it, never partial: the caller reads
 * that key on its own.
 */
export interface TrackerEpicReads {
  /** The outline of each epic. Optional: `getIssue` and `listChildren` read one. */
  epicOutlines?(
    keys: ReadonlyArray<string>,
    options?: FacetReadOptions,
  ): Promise<Map<string, EpicOutline>>;
  /** Each issue with its relations. Optional: `poolIssue` and `listRelations` read one. */
  relatedIssues?(
    keys: ReadonlyArray<string>,
    options?: FacetReadOptions,
  ): Promise<Map<string, RelatedIssue>>;
}
