/** How a pickup that needs nothing reads: the repository's start rules refused its claim, its claimed item is idle but not yet stalled, or a served person started the item themselves. */
export type PickupClass =
  | "pickup-ended"
  | "pickup-refused"
  | "claimed-idle"
  | "claimed-unread"
  | "claimed"
  | "claimed-by-person"
  | "claimed-pr-open"
  /** A claimed item with no running session that an open pull request's drive carries, in whatever state it is (`carried-pr.ts`). */
  | "claimed-carried"
  /** A claimed item with no running session that a merged pull request links: its follow-up settles it (`carried-pr.ts`). */
  | "claimed-merged"
  /** Under the host's `priorities.enforce`: a pickup whose priority lane is out of rotation (`priorities-order.ts`). */
  | "lane-paused"
  | "red-base";
