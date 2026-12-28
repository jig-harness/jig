// Scope: a snapshot's evidence as the installed harness takes it. One of an
// older release refuses a snapshot that has the levels of trust, or a field for
// what Jig itself says, so it gets the evidence without them.
import { withPlainComments } from "@jig/protocol/author-trust";
import { type HarnessRelease, harnessTakes } from "./harness.ts";
import type { Evidence } from "./workspace.ts";

/** The evidence in the form of older releases. What Jig says is left out, and
 * never put in a comment instead. */
function plainEvidence(evidence: Evidence): Evidence {
  const { tracker, threads, followup } = evidence;
  return {
    ...evidence,
    ...(tracker ? { tracker: withPlainComments(tracker) } : {}),
    ...(threads
      ? {
          threads: threads.map(({ rawPath: _, isSummary: __, ...thread }) =>
            withPlainComments(thread),
          ),
        }
      : {}),
    ...(followup
      ? {
          followup: {
            mergeSha: followup.mergeSha,
            owedArms: followup.owedArms,
          },
        }
      : {}),
  };
}

/** Fit the evidence of each attempt to the pinned harness. It is asked once,
 * when there is first something to leave out, and again only if it could not
 * say. An attempt keeps the form it began with: a late answer would change its
 * evidence, and its work would count as stale. */
export function evidenceFor(
  release: HarnessRelease,
  takes: typeof harnessTakes = harnessTakes,
) {
  let known: boolean | undefined;
  return () => {
    let isWhole: boolean | undefined;
    return async (
      evidence: Evidence,
      ending: AbortSignal,
    ): Promise<Evidence> => {
      const plain = plainEvidence(evidence);
      if (JSON.stringify(plain) === JSON.stringify(evidence)) return evidence;
      if (isWhole === undefined) {
        known ??= await takes(release, "authorTrust", ending);
        isWhole = known === true;
      }
      return isWhole ? evidence : plain;
    };
  };
}
