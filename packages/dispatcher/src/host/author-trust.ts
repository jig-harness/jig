// Scope: a snapshot's evidence as the installed harness takes it. One of an
// older release refuses a snapshot that has the levels of trust, or a field for
// what Jig itself says, so it gets the evidence without them.
import { withPlainComments } from "@jig/protocol/author-trust";
import { type HarnessSource, harnessTakes } from "./harness.ts";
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
 * say or another release is in force (`inForce` names it). An attempt keeps the form it began with: a late answer would change its
 * evidence, and its work would count as stale. */
export function evidenceFor(
  release: HarnessSource,
  takes: typeof harnessTakes = harnessTakes,
  inForce: () => string = () => "",
) {
  let known: boolean | undefined;
  let knownOf = "";
  return () => {
    let isWhole: boolean | undefined;
    return async (
      evidence: Evidence,
      ending: AbortSignal,
    ): Promise<Evidence> => {
      const plain = plainEvidence(evidence);
      if (JSON.stringify(plain) === JSON.stringify(evidence)) return evidence;
      if (isWhole === undefined) {
        const name = inForce();
        if (name !== knownOf) known = undefined;
        knownOf = name;
        known ??= await takes(release, "authorTrust", ending);
        isWhole = known === true;
      }
      return isWhole ? evidence : plain;
    };
  };
}
