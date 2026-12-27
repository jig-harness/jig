import type { FeedPosition } from "../../storage/index.ts";
import type { CursorOwner as Owner } from "./cursor.ts";
import type { FeedQuery as Query } from "./feed-read-slices.ts";
import type { PartCursor } from "./snapshot-parts.ts";

export interface FeedCursor {
  readonly owner: Owner;
  readonly query: Query;
  readonly position: FeedPosition;
  readonly streamSeq: number;
  readonly healthStamp?: string;
  readonly trackerStamp?: string | undefined;
  readonly iconDigest?: string | undefined;
  readonly inboxStamp?: string | undefined;
  readonly roster?: string | undefined;
}

export interface PageCursor {
  readonly owner: Owner;
  readonly watermark: number;
  readonly roster?: string | undefined;
  readonly sort: string;
  readonly workId: string;
  readonly part?: PartCursor | undefined;
  /** This was the last page of its part, so the next part has to be read. */
  readonly ended?: true;
}
