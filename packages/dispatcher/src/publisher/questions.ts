// Scope: an attempt that ended with its agent's question for a person
// (docs/adr/ADR-0036). It published nothing. The question is on disk from the
// moment the agent gave it until the Hub was told, whichever process tells it.
import type { WorkResultRequest } from "@jig/protocol/contract";
import type { PublicationClaim } from "./proposal.ts";
import type { Asked, Ended, Publication } from "./publications.ts";
import type { Reported } from "./results.ts";

/** What closes an attempt that has nothing to publish. */
export interface CloseRequest extends Reported {
  readonly claim: PublicationClaim;
  readonly signal: AbortSignal;
  readonly executionMeta?: NonNullable<
    WorkResultRequest["payload"]["executionMeta"]
  >;
}

/** `finish` closes an attempt at the Hub with the end that is kept. */
export function askedQuestions(
  publicationOf: (claim: PublicationClaim) => Publication,
  now: () => number,
  finish: (
    request: CloseRequest,
    end: () => Ended,
  ) => Promise<Ended | undefined>,
) {
  function of(claim: PublicationClaim): Asked | undefined {
    const end = publicationOf(claim).ended()?.end;
    return end?.state === "asked" ? end : undefined;
  }

  return {
    of,

    keep(claim: PublicationClaim, question: Asked["question"]) {
      const publication = publicationOf(claim);
      if (!publication.ended())
        publication.end({ state: "asked", question }, now());
    },

    /** Tell the Hub. What the run used is kept with the question before the
     * first report, and from there on every report says the same. */
    tell(request: CloseRequest, question: Asked["question"]) {
      const { claim, executionMeta, measured } = request;
      const publication = publicationOf(claim);
      const asked = of(claim) ?? { state: "asked", question };
      if (!asked.usage && !asked.executionMeta)
        publication.end(
          {
            ...asked,
            ...(executionMeta ? { executionMeta } : {}),
            ...measured,
          },
          publication.ended()?.endedAtMs ?? now(),
        );
      return finish(request, () => asked);
    },
  };
}
