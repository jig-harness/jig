// Scope: the publication check across the registries of several namespaces.
// A pull request from a fork in another namespace, or a tracker namespace
// held elsewhere, is verified through the one registry that holds it: a
// registry never answers for a subject outside its namespace, and a subject
// that no registry or more than one registry holds proves nothing.
import type { VerifiedBinding } from "./binding.ts";
import {
  affectedSubjects,
  decidePublication,
  type PublicationAllowed,
  type PublicationInput,
  publicationProblem,
} from "./publication.ts";
import { isRefusal, type Refusal, refuse, settle } from "./refusals.ts";
import type { SourceBindings } from "./service.ts";
import { type SourceSubject, subjectKey, subjectProblem } from "./subjects.ts";

/** The one registry among `registries` that holds `subject`. */
function coveringRegistry(
  registries: readonly SourceBindings[],
  subject: SourceSubject,
): SourceBindings {
  const problem = subjectProblem(subject);
  if (problem !== null) refuse(`invalid-subject: ${problem}`);
  const covering = registries.filter((registry) => registry.covers(subject));
  const [only] = covering;
  if (only === undefined)
    refuse(
      `registry-uncovered: no registry consulted holds ${subjectKey(subject)}`,
    );
  if (covering.length > 1)
    refuse(
      `registry-ambiguous: ${covering.length} registries consulted hold ${subjectKey(subject)}`,
    );
  return only;
}

/**
 * Whether one publication may go ahead, each affected source verified
 * through the registry that holds it, then decided as one registry's
 * `checkPublication` decides; `nowMs` stamps the answer.
 */
export function checkPublicationAcross(options: {
  registries: readonly SourceBindings[];
  input: PublicationInput;
  nowMs: () => number;
}): Promise<PublicationAllowed | Refusal> {
  return settle(async () => {
    const { input } = options;
    const problem = publicationProblem(input);
    if (problem !== null) refuse(`invalid-publication: ${problem}`);
    const bindings: VerifiedBinding[] = [];
    for (const subject of affectedSubjects(input.target)) {
      const answer = await coveringRegistry(options.registries, subject).verify(
        subject,
      );
      if (isRefusal(answer)) return answer;
      bindings.push(answer);
    }
    return decidePublication(input, bindings, options.nowMs());
  });
}
