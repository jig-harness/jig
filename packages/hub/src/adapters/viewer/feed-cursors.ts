import type { FeedPosition } from "../../storage/index.ts";
import type { CursorOwner as Owner } from "./cursor.ts";
import type { FeedQuery as Query } from "./feed-read-slices.ts";

export interface FeedCursor {
  readonly owner: Owner;
  readonly query: Query;
  readonly position: FeedPosition;
  readonly streamSeq: number;
  readonly healthStamp?: string;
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
}
