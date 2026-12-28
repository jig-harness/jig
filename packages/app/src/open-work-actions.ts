import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { type LiveState, readable } from "./viewer-rules.ts";
import { workReadReady } from "./open-view.ts";

/** Early requests come only from the displayed item and its confirmed revision.
 * The Hub still checks the current grant and action precondition in its write.
 * A dispatch names no attempt, so the Hub cannot tell a press from before the
 * last attempt: like Hold, it waits for the feed. */
export class OpenWorkActions {
  #row: ViewerRowUpdate | undefined;
  #epoch = -1;
  readonly #state: () => LiveState;

  constructor(state: () => LiveState) {
    this.#state = state;
  }

  set(row: ViewerRowUpdate | undefined, scopeEpoch: number): void {
    this.#row = row;
    this.#epoch = scopeEpoch;
  }

  confirmed(workId: string | undefined): boolean {
    const state = this.#state();
    return (
      this.#row !== undefined &&
      this.#row.workId === workId &&
      state.phase === "catching-up" &&
      workReadReady(state) &&
      state.scopeEpoch === this.#epoch
    );
  }

  readable(
    kind: string,
    phase: string,
    parallelWork: boolean,
    payload: unknown,
  ): boolean {
    return readable(kind, phase, parallelWork) || this.allows(kind, payload);
  }

  allows(kind: string, value: unknown): boolean {
    if (!value || typeof value !== "object" || !this.#row) return false;
    const args = value as Record<string, unknown>;
    const id = this.#row.workId;
    if (!this.confirmed(id)) return false;
    if (kind === "merge.show")
      return (
        Array.isArray(args.workIds) &&
        args.workIds.length === 1 &&
        args.workIds[0] === id
      );
    if (args.workId !== id) return false;
    switch (kind) {
      case "work.publication.show":
        return true;
      case "work.publication.decide":
        return (
          args.action === "approve" &&
          typeof args.expectedOccurrenceId === "string"
        );
      case "merge.wish":
        if (
          args.mode !== "merge" ||
          typeof args.expectedOccurrenceId !== "string"
        )
          return false;
        // A direct merge also names the same evidence as the displayed pull.
        return args.expectedEvidenceRevision === this.#row.evidenceRevision;
      case "work.retry":
        return (
          args.expectedEvidenceRevision === this.#row.evidenceRevision &&
          typeof args.attempt === "number" &&
          args.attempt === this.#row.attempt
        );
      default:
        return false;
    }
  }
}
