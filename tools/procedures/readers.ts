/**
 * What an evidence reader is: a named, versioned piece of trusted code that
 * collects facts from the two commits of one historical change and says how
 * much of them it got. It is given no path, no environment and no network,
 * only a `History`, and it never edits its facts to make them safe: sanitizing
 * and bounding them is the snapshot's work, done alike for every reader.
 *
 * A reader raises its version when the same change would give other facts.
 */
import type { CaseInput } from "./contract.ts";
import type { History } from "./history.ts";

/**
 * A reader's answer. Facts are what JSON can hold; others are a defect. Facts
 * that nest over 100 levels or hold a number that is not finite can come from
 * the case itself, and leave a gap instead. A gap says in a few words what is lacking, so that
 * "could not be read" is never taken for "nothing was found". A reader need
 * not tell git's own failure from a gap: the snapshot asks the history.
 */
export type ReaderResult =
  | { coverage: "complete"; facts: unknown }
  | { coverage: "partial"; facts: unknown; gap: string }
  | { coverage: "unavailable"; gap: string };

export interface EvidenceReader {
  /** The evidence identifier a case requires it by and a response cites. */
  name: string;
  version: string;
  read(
    history: History,
    input: CaseInput,
    signal?: AbortSignal,
  ): Promise<ReaderResult>;
}

/** Every path the change touched, each with its kind and, for a rename, its former name. */
export const changedPathsReader: EvidenceReader = {
  name: "changed_paths",
  version: "1",
  async read(history, _input, signal) {
    const changes = await history.changedPaths(signal);
    return changes.ok
      ? { coverage: "complete", facts: { changes: changes.value } }
      : { coverage: "unavailable", gap: changes.failure.reason };
  },
};
