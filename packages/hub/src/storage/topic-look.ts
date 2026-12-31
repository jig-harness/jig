// Scope: how each read of a topic looks at it: as the caller reaches it now, and
// once more when it has the words. Waiting for the log takes time, in which the
// topic can close to the caller or the person can be erased.
import type { TopicShown } from "@jig/protocol/topic-calls";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { type Queries, readQuery } from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import { topicPersonObject } from "./topic-person-schema.ts";
import {
  reachedTopic,
  type TokenReaches,
  type TopicRow,
} from "./topic-rows.ts";

export interface TopicReader {
  readonly person: string;
  readonly reaches: TokenReaches;
}
export type Shown<View extends TopicShown["view"]> = Extract<
  TopicShown,
  { readonly view: View }
>;
/** Undefined for a topic that is not there for this caller. */
type Answer<View extends TopicShown["view"]> = Promise<
  RecoveryResult<Shown<View> | undefined>
>;

export function topicLook(read: Queries) {
  /** The rows keep the number of an erased person, so that is asked too. */
  const isErased = (person: string) =>
    purgedThrough(read, topicPersonObject(person)) > 0;

  const topicFor = ({ person, reaches }: TopicReader, topicId: string) =>
    readQuery(() =>
      isErased(person)
        ? undefined
        : reachedTopic(read, person, topicId, reaches),
    );

  /** What `show` makes of the topic, if the caller reaches it before and after. */
  async function ofTopic<View extends TopicShown["view"]>(
    reader: TopicReader,
    topicId: string,
    show: (topic: TopicRow) => Answer<View>,
  ): Answer<View> {
    const topic = topicFor(reader, topicId);
    if (!topic) return success(undefined);
    const shown = await show(topic);
    return shown.ok && !topicFor(reader, topicId) ? success(undefined) : shown;
  }

  return { isErased, topicFor, ofTopic };
}
