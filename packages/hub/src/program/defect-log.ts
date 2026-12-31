// Scope: the fields that a line of the operator's log on a defect may hold. The
// logger drops every value that is not listed here, so whoever reports a defect
// takes the name of its phase from this list.
const DEFECT_PHASES = [
  "request",
  "clock",
  "startup",
  "administration",
  "pickups",
  "rounds",
  "followups",
  "adoptions",
  "lapses",
  "unknown-writes",
  "push",
  "later-questions",
  "inbox-upkeep",
] as const;
export type DefectPhase = (typeof DEFECT_PHASES)[number];

export const DEFECT_LOG_EVENTS = {
  "hub.defect": {
    phase: { codes: DEFECT_PHASES },
    listener: { labels: ["host", "webhooks", "feed", "auth"] },
  },
} as const;
