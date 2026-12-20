// Scope: the approvals from Work that reached this host, each for one attempt.
import type { WorkPublicationApprovedEvent } from "@jig/protocol/contract";
import type { AttemptRef } from "./publish.ts";

/** The newest decision about each attempt, until the attempt is over. */
export function workDecisions() {
  const decisions = new Map<string, WorkPublicationApprovedEvent>();
  const keyOf = ({ workId, attempt }: AttemptRef) => `${workId}#${attempt}`;
  return {
    approved(event: WorkPublicationApprovedEvent) {
      decisions.set(keyOf(event.payload), event);
    },
    of: (attempt: AttemptRef) => decisions.get(keyOf(attempt)),
    over(attempt: AttemptRef) {
      decisions.delete(keyOf(attempt));
    },
  };
}
