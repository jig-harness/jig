// Scope: how the owner of a topic archives it and takes it back. Each is one
// decision with one event. An archived topic asks nothing and takes no write of
// an agent, because every one of those starts from an active topic. Its rows
// stay as they are, so all of it is back once the owner takes it back.
import {
  MAX_ARCHIVINGS_PER_HOUR,
  type TopicArchive,
  type TopicArchived,
} from "@jig/protocol/topic-page";
import { sql } from "drizzle-orm/sql";
import { type Queries, refuse } from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { openedTopic } from "./topic-page-rows.ts";
import {
  advance,
  countOf,
  topicReceipts,
  type TopicSender,
} from "./topic-writes.ts";

const HOUR_MS = 3_600_000;

/** A person on their own page. */
export interface ArchivingPerson extends TopicSender {
  /** Whether their session stands now, asked inside the decision. */
  readonly stands: () => boolean;
}

export function topicArchiveOperations(
  mutate: RecoveryMutation,
  now: () => number,
) {
  const written = topicReceipts(mutate, now);
  return {
    /** To ask for the state that the topic has already is no event. Its receipt
     * is kept, so that a late repeat never undoes what the owner did since, and
     * it counts in the hour like any other. */
    archiveTopic(by: ArchivingPerson, { topicId, archived }: TopicArchive) {
      const owned = (tx: Queries) => {
        const topic = openedTopic(tx, by.person, topicId);
        return topic?.role === "owner" ? topic : undefined;
      };
      return written<TopicArchived>(
        by,
        (tx) => {
          if (!by.stands()) return refuse("grant-unavailable");
          return owned(tx) ? undefined : refuse("not-found");
        },
        () => true,
        (tx, nowMs) => {
          const topic = owned(tx);
          if (!topic) return refuse("not-found");
          // Each press leaves its receipt, and only the owner has any.
          const recent = countOf(
            tx,
            sql`SELECT count(*) AS n FROM replay WHERE caller=${by.person} AND operation=${by.operation}
              AND received_ms>${nowMs - HOUR_MS} AND json_extract(outcome,'$.topicId')=${topicId}`,
          );
          if (recent >= MAX_ARCHIVINGS_PER_HOUR) return refuse("rate-limited");
          const { revision } = topic;
          if ((topic.state === "archived") === archived)
            return { ok: true, receipt: { topicId, archived, revision } };
          // The same term as in the events of the lead itself.
          const term = countOf(
            tx,
            sql`SELECT MAX(term) AS n FROM topic_lead WHERE p='work' AND topic_id=${topicId}`,
          );
          tx.run(sql`UPDATE topic SET state=${archived ? "archived" : "active"}
            WHERE p='work' AND topic_id=${topicId}`);
          const what = archived ? "archived" : "taken-back";
          return {
            ok: true,
            receipt: {
              topicId,
              archived,
              revision: advance(tx, topic, nowMs, what, { term }),
            },
          };
        },
      );
    },
  };
}
