// Scope: the words of a topic, kept as erasable evidence beside the log: how a
// text is named and written, and the one way to read it. Each text holds random
// bytes, so its digest, which stays in the log, cannot be guessed from words.
import type {
  AskedQuestion,
  TaskWording,
  TopicBrief,
} from "@jig/protocol/topic-calls";
import { orderTopicOptions } from "../topics/questions.ts";
import { digestBytes, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
  RecoveryResult,
} from "../recovery-log/port.ts";
import { HubStorageError, type Queries } from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export type Random = (size: number) => Uint8Array;

/** The title and the brief are one text, because a session needs both. */
export interface HeadText {
  readonly title: string | null;
  readonly brief: TopicBrief;
}
/** A question as it was asked, and the Hub's key for each option in the order
 * in which a person sees them. */
export interface QuestionText {
  readonly question: Omit<AskedQuestion, "stopped" | "dueAtMs" | "device">;
  readonly optionKeys: Readonly<Record<string, string>>;
}
/** A task as an agent handed it over. */
export interface TaskText {
  readonly task: TaskWording;
}
export interface JournalText {
  readonly text: string;
}

/** The words of a question with its options in the order in which people see
 * them, whatever the order in which the agent named them. */
export function shownWords({ question, optionKeys }: QuestionText) {
  const { wording, combinedOptions = {}, act = null } = question;
  const { options, recommended } = wording.call;
  const ordered = orderTopicOptions(options, recommended, combinedOptions);
  return {
    wording: { ...wording, call: { ...wording.call, options: ordered } },
    holdsUp: question.holdsUp,
    effects: question.effects,
    combinedOptions,
    act,
    optionKeys,
  };
}

export interface TextReference {
  readonly objectId: string;
  readonly revision: number;
  readonly digest: string;
}

export function randomHex(random: Random, size = 16): string {
  const bytes = random(size);
  if (bytes.byteLength !== size)
    throw new HubStorageError("storage-error", `expected ${size} random bytes`);
  return Buffer.from(bytes).toString("hex");
}

export const headTextObject = (topicId: string) => `topic-brief:${topicId}`;

/** A new name for text `place` of the entry that the decision commits as. No
 * later entry has the same `seq`, so no name can come back. */
export const entryTextObject = (seq: number, place: number, random: Random) =>
  `topic-text:${seq}.${place}.${randomHex(random)}`;

/** One text as evidence, with random bytes of its own. */
export function textEvidence(
  objectId: string,
  revision: number,
  words: HeadText | QuestionText | TaskText | JournalText,
  random: Random,
): RecoveryEvidence {
  const bytes = new TextEncoder().encode(
    canonicalJson({ v: 1, salt: randomHex(random), words }),
  );
  return { objectId, revision, digest: digestBytes(bytes), bytes };
}

export type ReadText = <Words>(
  reference: TextReference,
) => Promise<RecoveryResult<Words | undefined>>;

/** Reads a text whose digest the database holds. An erased one is undefined. */
export function textReader(
  read: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  serving: () => boolean,
): ReadText {
  return async <Words>(reference: TextReference) => {
    const bytes = await readVerifiedEvidence(
      read,
      log,
      fence,
      serving,
      reference,
    );
    if (!bytes.ok || !bytes.value) return bytes as RecoveryResult<undefined>;
    const stored = parseStoredJson(new TextDecoder().decode(bytes.value));
    if (typeof stored !== "object" || stored === null || !("words" in stored))
      throw new HubStorageError(
        "invalid-database",
        "invalid stored topic text",
      );
    return success(stored.words as Words);
  };
}
