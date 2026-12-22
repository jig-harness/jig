// Scope: carrying a source's history from one place that keeps it to the
// other: which versions follow the ones a place holds, and writing them into
// the registry byte for byte. Every version of every source goes onto the
// branch with one conditional update, so a writer that ends anywhere leaves
// the registry without any of them or with all.
import { MAX_SWAPS, requireRoom, swapFiles } from "./changes.ts";
import { sha256Hex } from "./digest.ts";
import { verifyModeHistoryFrom } from "./history.ts";
import { type ModeRecord, serializeModeRecord } from "./mode-record.ts";
import { checkStopped, isOid, write } from "./reader.ts";
import { messageOf, refuse } from "./refusals.ts";
import { type SourceSubject, subjectKey } from "./subjects.ts";
import {
  newPass,
  type Registry,
  readSubjectState,
  type SubjectState,
} from "./verify.ts";

/** Every version of one source's record, oldest first. */
export interface SourceHistory {
  readonly subject: SourceSubject;
  readonly records: readonly ModeRecord[];
}

/** The versions in `records` after the last one `held`, or null when `records`
 * does not hold that one, so neither history continues the other. */
export function followOn(
  held: readonly ModeRecord[],
  records: readonly ModeRecord[],
): readonly ModeRecord[] | null {
  const last = held.at(-1);
  if (last === undefined) return records;
  const text = serializeModeRecord(last);
  const at = records.findIndex(
    (record) => serializeModeRecord(record) === text,
  );
  return at < 0 ? null : records.slice(at + 1);
}

interface Planned {
  readonly state: SubjectState;
  readonly missing: readonly ModeRecord[];
}

async function plan(
  registry: Registry,
  { subject, records }: SourceHistory,
  signal?: AbortSignal,
): Promise<Planned> {
  const state = await readSubjectState(registry, subject, signal);
  const missing = followOn(state.versions, records);
  if (missing === null)
    return refuse(
      `registry-disagrees: ${state.path} is at a version that ${subjectKey(subject)} never had here`,
    );
  if (
    missing.length > 0 &&
    state.neverEnrolled &&
    subject.kind === "repository"
  )
    refuse(
      "namespace-never-enrolled: the namespace declares its repositories never enrolled, which must stay true",
    );
  const [first] = missing;
  if (first && first.priorDigest !== state.recordDigest)
    refuse(
      `registry-disagrees: the next version of ${state.path} does not follow the one the registry holds`,
    );
  // Nothing is written of a history that a reader would refuse afterwards.
  verifyModeHistoryFrom(
    state.path,
    state.latest && {
      text: serializeModeRecord(state.latest),
      digest: state.recordDigest ?? "",
      record: state.latest,
      everManaged: true,
    },
    await Promise.all(
      missing.map(async (record) => {
        const text = serializeModeRecord(record);
        return { text, digest: await sha256Hex(text) };
      }),
    ),
  );
  return { state, missing };
}

/** Write one commit per step, the nth holding the nth missing version of each
 * source, and point the branch at the last one. */
async function append(
  registry: Registry,
  head: string,
  planned: readonly Planned[],
  signal?: AbortSignal,
) {
  const steps = Math.max(...planned.map(({ missing }) => missing.length));
  const filesAt = (step: number) =>
    Object.fromEntries(
      planned.flatMap(({ state, missing }) => {
        const record = missing[step];
        return record ? [[state.path, serializeModeRecord(record)]] : [];
      }),
    );
  const attempt = crypto.randomUUID();
  const message = (step: number) =>
    `carry over version ${step + 1} of ${steps}\n\nAttempt: ${attempt}`;
  let parent = head;
  for (let step = 0; step < steps - 1; step += 1) {
    const stepPass = newPass(registry, undefined, signal);
    const written = await write(stepPass, () =>
      stepPass.store.writeCommit({
        parent,
        files: filesAt(step),
        message: message(step),
        timeMs: registry.nowMs(),
      }),
    );
    if (!written.ok || !isOid(written.value))
      return refuse(
        `registry-write-failed: the commit could not be written (${written.ok ? "malformed answer" : messageOf(written.error)})`,
        written.ok ? undefined : written.error,
      );
    parent = written.value;
  }
  const { answer } = await swapFiles(
    registry,
    newPass(registry, undefined, signal),
    {
      parent,
      expected: head,
      files: filesAt(steps - 1),
      message: message(steps - 1),
    },
  );
  return answer;
}

/** Bring the registry to the last version of each history, and say how many
 * versions that added. A registry that holds them all is left as it is. */
export async function extendRegistry(
  registry: Registry,
  histories: readonly SourceHistory[],
  signal?: AbortSignal,
): Promise<{ readonly added: number }> {
  let added = 0;
  let failure: { failed: string; cause?: unknown } | undefined;
  for (let attempt = 0; attempt <= MAX_SWAPS; attempt += 1) {
    // Once a ref update was attempted, settle it even if the caller stopped.
    const readSignal = added === 0 ? signal : undefined;
    const planned: Planned[] = [];
    for (const history of histories)
      planned.push(await plan(registry, history, readSignal));
    const open = planned.filter(({ missing }) => missing.length > 0);
    // Whatever the last update answered, the registry holds everything now.
    if (open.length === 0) return { added };
    checkStopped(signal);
    if (attempt === MAX_SWAPS) break;
    const [first] = open;
    // Another writer moved the branch between two reads: look again.
    if (!first || planned.some(({ state }) => state.head !== first.state.head))
      continue;
    requireRoom(
      first.state,
      Math.max(...open.map(({ missing }) => missing.length)),
    );
    added = open.reduce((sum, { missing }) => sum + missing.length, 0);
    const answer = await append(registry, first.state.head, open, signal);
    failure = typeof answer === "object" ? answer : undefined;
  }
  return failure
    ? refuse(
        `registry-update-failed: ${MAX_SWAPS} conditional updates did not land (last: ${failure.failed})`,
        failure.cause,
      )
    : refuse(
        `registry-contended: ${MAX_SWAPS} conditional updates lost to other changes`,
      );
}
