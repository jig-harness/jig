// Scope: one verification of several subjects of one registry. The pass, the
// registry's head and its namespace declaration are shared; each subject's
// record is read and judged on its own, so no subject is ever answered for by
// another's history.
import type { VerifiedBinding } from "./binding.ts";
import {
  authorityUnverified,
  isRefusal,
  type Refusal,
  settle,
} from "./refusals.ts";
import { type SourceSubject, subjectKey } from "./subjects.ts";
import {
  openRegistry,
  readSubjectStateAt,
  type Registry,
  requireBinding,
  scopeProblem,
} from "./verify.ts";

/**
 * How many subjects' histories are read at once. The GitHub adapter reads one
 * file ahead over up to 400 commits, 16 requests at once, and GitHub refuses
 * more than 100 concurrent requests.
 */
const SUBJECTS_AT_ONCE = 4;

/** One distinct subject, and where in the input it stands. */
interface Asked {
  subject: SourceSubject;
  at: number[];
}

/** A copy of a checked subject's fields, inherited ones included. */
function copyOf(subject: SourceSubject): SourceSubject {
  if (subject.kind === "tracker") {
    const { kind, trackerInstanceId, trackerNamespace } = subject;
    return { kind, trackerInstanceId, trackerNamespace };
  }
  const { kind, forgeId, ownerId, repoId } = subject;
  return { kind, forgeId, ownerId, repoId };
}

/**
 * Verifies several subjects of one registry in one pass, a bounded number of
 * histories at once. A registry-level refusal is returned for every subject in
 * scope; a subject's own refusal stays its own. Results keep the input's
 * order, and a repeated subject is verified once.
 */
export async function verifySubjects(
  registry: Registry,
  subjects: readonly SourceSubject[],
  signal?: AbortSignal,
): Promise<readonly (VerifiedBinding | Refusal)[]> {
  const results = new Array<VerifiedBinding | Refusal>(subjects.length);
  const unique = new Map<string, Asked>();
  for (const [index, subject] of subjects.entries()) {
    const problem = scopeProblem(registry, subject);
    if (problem !== null) {
      results[index] = authorityUnverified(problem);
      continue;
    }
    // A copy: the subject may wait for its turn, and its caller must not be
    // able to change by then which source the answer is about.
    const copy = copyOf(subject);
    const key = subjectKey(copy);
    const seen = unique.get(key);
    if (seen === undefined) unique.set(key, { subject: copy, at: [index] });
    else seen.at.push(index);
  }
  if (unique.size === 0) return results;
  const answer = ({ at }: Asked, result: VerifiedBinding | Refusal) => {
    for (const index of at) results[index] = result;
  };

  const opened = await settle(() => openRegistry(registry, signal));
  if (isRefusal(opened)) {
    for (const asked of unique.values()) answer(asked, opened);
    return results;
  }
  // The workers share one iterator, so each subject is taken by one of them.
  const waiting = unique.values();
  const work = async () => {
    for (const asked of waiting)
      answer(
        asked,
        await settle(async () =>
          requireBinding(await readSubjectStateAt(opened, asked.subject)),
        ),
      );
  };
  await Promise.all(Array.from({ length: SUBJECTS_AT_ONCE }, work));
  return results;
}
