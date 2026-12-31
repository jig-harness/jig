// Scope: the merges asked for from this page. The Hub takes the Inbox card of
// a pull request away at once, while its row stays ready until GitHub answers.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { READY_FROM_WORK } from "./inbox-words.ts";

/** The item that this page draws from a ready row stands for one commit. */
export const readyRowOccurrence = (workId: string, headSha: string) =>
  `${READY_FROM_WORK}${workId}:${headSha}`;

export class MergesAsked {
  readonly #asked = new Set<string>();
  readonly #changed: () => void;

  constructor(changed: () => void = () => undefined) {
    this.#changed = changed;
  }

  /** The Hub has recorded a request to merge this commit. */
  record(workId: string, headSha: string): void {
    this.#asked.add(readyRowOccurrence(workId, headSha));
    this.#changed();
  }

  /** Whether the item says no more than that the same commit is ready. A card
   * from the Hub always waits, also where the merge did not happen. */
  settles({ occurrenceId }: ViewerInboxItem): boolean {
    return occurrenceId !== undefined && this.#asked.has(occurrenceId);
  }

  /** Another person, or another grant. */
  clear(): void {
    this.#asked.clear();
  }
}
