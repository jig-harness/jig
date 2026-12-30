// Scope: the one table that says whether a token may use a topic.
import { expect, test } from "bun:test";
import type { LiveViewerGrant, ViewerTokenRecord } from "../ports.ts";
import {
  mayCreateTopic,
  storedAgentTerms,
  type TopicFacts,
  type TopicReach,
  topicReach,
} from "../topic-reach.ts";

const NOW = 1_800_000_000_000;
const ALICE = "front:alice";
const TOPIC = "topic-1";
const grant: LiveViewerGrant = {
  principalId: ALICE,
  principalKind: "human",
  grantRevision: 3,
  expiresAtMs: NOW + 1_000,
  scopeDigest: "sha256:0",
  repositories: ["sample/widgets"],
  capabilities: ["work.read", "work.operate"],
  fleetScope: "all",
};
const plain: ViewerTokenRecord = {
  tokenId: "second",
  secretHash: "hash",
  principalId: ALICE,
  tokenClass: "human-cli",
  label: "agent",
  repositories: grant.repositories,
  capabilities: grant.capabilities,
  createdAtMs: NOW - 1,
  expiresAtMs: NOW + 1_000,
  renewedUntilMs: NOW + 1_000,
  grantRevision: 3,
  revokedAtMs: null,
};
const agent: ViewerTokenRecord = {
  ...plain,
  forAgent: { createTopics: true, topics: [] },
};
const named: ViewerTokenRecord = {
  ...plain,
  forAgent: { createTopics: false, topics: ["mark-of-second"] },
};
const by = (creator?: string, personReaches = true): TopicFacts => ({
  marks: ["second", "first", "oldest"].map((one) => `mark-of-${one}`),
  createdBy: creator && `mark-of-${creator}`,
  personReaches,
});

const TABLE: readonly [
  string,
  TopicReach,
  ViewerTokenRecord,
  TopicFacts | undefined,
  Partial<LiveViewerGrant>?,
][] = [
  ["created by this token", "created", agent, by("second")],
  ["created by the token it replaced", "created", agent, by("first")],
  ["created by one replaced before that", "created", agent, by("oldest")],
  ["created by another token of the person", "closed", agent, by("other")],
  ["created by the person, not by a token", "closed", agent, by()],
  ["named", "named", named, by("other")],
  ["named, and created by its predecessor", "created", named, by("first")],
  ["not named", "closed", named, { ...by("other"), marks: ["mark-of-2"] }],
  [
    "named for the token it replaced",
    "named",
    { ...named, forAgent: { createTopics: false, topics: ["mark-of-first"] } },
    by("other"),
  ],
  [
    "named by its plain ID, as before there were marks",
    "closed",
    { ...named, forAgent: { createTopics: false, topics: [TOPIC] } },
    by("other"),
  ],
  ["created, but the person lost it", "closed", agent, by("second", false)],
  ["named, but the person lost it", "closed", named, by("other", false)],
  ["no such topic", "closed", named, undefined],
  ["a program's, by this very token", "closed", plain, by("second")],
  [
    "a revoked token",
    "closed",
    { ...agent, revokedAtMs: NOW - 1 },
    by("second"),
  ],
  ["an ended token", "closed", { ...agent, expiresAtMs: NOW }, by("second")],
  [
    "a replaced token after its grace",
    "closed",
    {
      ...agent,
      rotation: { successorId: "third", grantRevision: 3, graceEndsAtMs: NOW },
    },
    by("second"),
  ],
  [
    "a service",
    "closed",
    { ...agent, tokenClass: "service-read" },
    by("second"),
    { principalKind: "service" },
  ],
  [
    "somebody else's grant",
    "closed",
    agent,
    by("second"),
    { principalId: "front:bob" },
  ],
  ["an ended grant", "closed", agent, by("second"), { expiresAtMs: NOW }],
];

test.each(TABLE)("a topic: %s", (_name, reach, token, topic, changed = {}) => {
  expect(
    topicReach({
      token,
      grant: { ...grant, ...changed },
      nowMs: NOW,
      topic,
    }),
  ).toBe(reach);
});

test("only a live token with the right creates a topic", () => {
  const may = (token: ViewerTokenRecord, changed = {}) =>
    mayCreateTopic({ token, grant: { ...grant, ...changed }, nowMs: NOW });
  expect(may(agent)).toBe(true);
  expect(may(named)).toBe(false);
  expect(may(plain)).toBe(false);
  expect(may({ ...agent, revokedAtMs: NOW })).toBe(false);
  expect(may(agent, { expiresAtMs: NOW })).toBe(false);
  expect(
    may({ ...agent, tokenClass: "service-read" }, { principalKind: "service" }),
  ).toBe(false);
});

test("stored terms that cannot be read give nothing", () => {
  const good = { createTopics: true, topics: [TOPIC] };
  expect(storedAgentTerms(good)).toEqual(good);
  for (const bad of [
    undefined,
    null,
    true,
    "agent",
    [],
    {},
    { createTopics: true },
    { createTopics: "true", topics: [] },
    { createTopics: 1, topics: [] },
    { createTopics: true, topics: TOPIC },
    { createTopics: true, topics: [1] },
    // What a later version may add, perhaps as a limit.
    { ...good, operations: ["topic.read"] },
    { ...good, kind: "program" },
    { ...good, endsAtMs: undefined },
  ])
    expect(storedAgentTerms(bad)).toBeUndefined();
});
