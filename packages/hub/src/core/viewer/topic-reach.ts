// Scope: whether a token may use a topic. Every operation that a token can make
// on a topic asks this, and no other place decides it. Pure: no clock and no
// storage.
import { tokenProblem } from "./authority.ts";
import type {
  AgentTerms,
  LiveViewerGrant,
  ViewerTokenRecord,
} from "./ports.ts";

/** A topic as the Hub's storage has it. */
export interface TopicFacts {
  /** The topic's marks for the token and for those that it replaced, directly
   * or through others. The Hub's storage holds no other name for the pair. */
  readonly marks: readonly string[];
  /** The mark in the topic's first event, if a token created it. */
  readonly createdBy?: string | undefined;
  /** Whether the token's person may use the topic at this moment. */
  readonly personReaches: boolean;
}

export interface TopicQuestion {
  readonly token: ViewerTokenRecord;
  /** The grant that the token stands on now. */
  readonly grant: LiveViewerGrant;
  readonly nowMs: number;
  /** Left out when no such topic exists, which reads as one that is closed. */
  readonly topic?: TopicFacts | undefined;
}

export type TopicReach = "created" | "named" | "closed";

/** Why the topic is open to the token, or that it is closed. */
export function topicReach({
  token,
  grant,
  nowMs,
  topic,
}: TopicQuestion): TopicReach {
  const terms = token.forAgent;
  if (!terms || !topic?.personReaches) return "closed";
  if (grant.principalKind !== "human" || tokenProblem(token, grant, nowMs))
    return "closed";
  const { marks, createdBy } = topic;
  if (createdBy !== undefined && marks.includes(createdBy)) return "created";
  return marks.some((mark) => terms.topics.includes(mark)) ? "named" : "closed";
}

/** Whether the token may create a topic now. */
export const mayCreateTopic = ({
  token,
  grant,
  nowMs,
}: Pick<TopicQuestion, "token" | "grant" | "nowMs">): boolean =>
  token.forAgent?.createTopics === true &&
  grant.principalKind === "human" &&
  tokenProblem(token, grant, nowMs) === undefined;

const TERMS: readonly string[] = [
  "createTopics",
  "topics",
] satisfies (keyof AgentTerms)[];

/** The terms of a stored token. What cannot be read gives nothing, as in a
 * token from before there were any. Nor does an unknown field: a later version
 * may have stored a limit there. */
export function storedAgentTerms(value: unknown): AgentTerms | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { createTopics, topics } = value as Partial<
    Record<keyof AgentTerms, unknown>
  >;
  return Object.keys(value).every((key) => TERMS.includes(key)) &&
    typeof createTopics === "boolean" &&
    Array.isArray(topics) &&
    topics.every((one): one is string => typeof one === "string")
    ? { createTopics, topics }
    : undefined;
}
