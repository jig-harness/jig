/** Structural payloads of stable JSON markers, including earlier claim markers without an attempt. */
import { s } from "../shapes.ts";

export const CLAIM_OUTCOMES = ["claimed", "released", "unresolved"] as const;
/**
 * A claim a person started ahead of the item's open blockers: their reason,
 * the identity the claim acted as, the override's attempt id, and each open
 * blocker's key and state as the claim read them (`null` for one it could
 * not read or whose shared visibility is unverified); `preflight` is the
 * category of the preflight refusal it cleared, when present.
 */
const CLAIM_OVERRIDE_FIELDS = {
  attempt: s.optional(s.string()),
  reason: s.string(),
  person: s.string(),
  blockers: s.array(
    s.object({ key: s.string(), state: s.nullable(s.string()) }),
  ),
};
export const CLAIM_OVERRIDE_SHAPE = s.object({
  ...CLAIM_OVERRIDE_FIELDS,
  preflight: s.optional(s.literal("blockers")),
});
// Historical extra metadata remains readable and carries no claim authority.
export const CLAIM_OVERRIDE_READ_SHAPE = s.object({
  ...CLAIM_OVERRIDE_FIELDS,
  preflight: s.optional(s.string()),
});
export const CLAIM_MARKER_PAYLOAD_SHAPE = s.object({
  // Earlier readers ignore a malformed attempt, so its presence does not govern acceptance.
  attempt: s.optional(s.unknown()),
  session: s.string(),
  branch: s.string(),
  claimant: s.string(),
  // Stable markers permitted extra fields. The reader decodes holder evidence separately.
  holder: s.optional(s.unknown()),
  override: s.optional(CLAIM_OVERRIDE_SHAPE),
});
export const CLAIM_OUTCOME_PAYLOAD_SHAPE = s.object({
  attempt: s.string(),
  outcome: s.enum(CLAIM_OUTCOMES),
});

/** The destination of a move out of an epic, as the move record writes it. */
const PLAN_EPIC_MOVE_TARGET_SHAPE = s.union([
  s.object(
    { epic: s.string({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  s.object(
    {
      newEpic: s.object(
        {
          title: s.string({ minLength: 1 }),
          type: s.optional(s.string({ minLength: 1 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  s.object({ backlog: s.literal(true) }, { additionalProperties: false }),
]);

/** The standing record marker of an approved move out of an epic. */
const PLAN_EPIC_MOVE_STANDING_SHAPE = s.object(
  {
    token: s.string({ minLength: 1 }),
    issue: s.string({ minLength: 1 }),
    digest: s.string({ minLength: 1 }),
    to: PLAN_EPIC_MOVE_TARGET_SHAPE,
  },
  { additionalProperties: false },
);

/** The marker recording the follow-up epic filed for a move. */
const PLAN_EPIC_MOVE_DESTINATION_SHAPE = s.object(
  {
    token: s.string({ minLength: 1 }),
    destination: s.string({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/** The marker withdrawing a move record after the move was refused before reparenting. */
const PLAN_EPIC_MOVE_RETRACTED_SHAPE = s.object(
  {
    token: s.string({ minLength: 1 }),
    retracted: s.literal(true),
  },
  { additionalProperties: false },
);

/** The record, destination and retraction markers of a move out of an epic. */
export const PLAN_EPIC_MOVE_RECORD_SHAPE = s.union([
  PLAN_EPIC_MOVE_STANDING_SHAPE,
  PLAN_EPIC_MOVE_DESTINATION_SHAPE,
  PLAN_EPIC_MOVE_RETRACTED_SHAPE,
]);

/** The attachment header fields its reader uses; other metadata is checked when the file is read. */
export const ATTACHMENT_MARKER_SHAPE = s.object({
  form: s.enum(["comment", "link"]),
  title: s.string(),
  filename: s.string(),
  subtitle: s.optional(s.unknown()),
  contentType: s.optional(s.unknown()),
  size: s.optional(s.unknown()),
  sha256: s.optional(s.unknown()),
  url: s.optional(s.unknown()),
});

/** The sent-answer reader checks only the envelope; its payload adds no authority. */
export const ANSWER_PAYLOAD_SHAPE = s.object({
  pr: s.optional(s.unknown()),
  decision: s.optional(s.unknown()),
  choice: s.optional(s.unknown()),
  via: s.optional(s.unknown()),
});

const SHA256_DIGEST = s.string({ pattern: "^sha256:[0-9a-f]{64}$" });
const COMMIT_SHA = s.string({ pattern: "^[0-9a-f]{7,64}$" });

export const EPIC_VERDICTS = [
  "ACCEPT",
  "ACCEPT-WITH-FOLLOWUPS",
  "REJECT",
] as const;

const EPIC_ACCEPT_CLAIM_OUTCOMES = ["ended", "died"] as const;

const EPIC_STATUS_ENTRY_SHAPE = s.object({
  path: s.string({ minLength: 1 }),
  heading: s.string({ minLength: 1 }),
  present: s.boolean(),
});

/** Structured metadata paired with the last-line verdict marker on an epic acceptance report. */
export const EPIC_ACCEPTANCE_META_PAYLOAD_SHAPE = s.object({
  verdict: s.enum(EPIC_VERDICTS),
  epicDescHash: SHA256_DIGEST,
  baseHead: COMMIT_SHA,
  childWatermark: SHA256_DIGEST,
  children: s.object({
    completed: s.array(s.string()),
    abandoned: s.array(s.string()),
    open: s.array(s.string()),
    personTails: s.array(s.string()),
    ordinaryTails: s.array(s.string()),
  }),
  statusEntries: s.object({
    plan: s.optional(s.nullable(EPIC_STATUS_ENTRY_SHAPE)),
    roadmap: s.optional(s.nullable(EPIC_STATUS_ENTRY_SHAPE)),
  }),
  manualOps: s.boolean(),
});

/** Shared tracker claim posted by the owner host before launching an epic acceptance pass. */
export const EPIC_ACCEPT_CLAIM_PAYLOAD_SHAPE = s.object({
  childWatermark: SHA256_DIGEST,
  epicDescHash: SHA256_DIGEST,
  host: SHA256_DIGEST,
  launchId: s.string({ minLength: 1 }),
  leaseExpiresAt: s.string({ minLength: 1 }),
  requestUrl: s.optional(s.nullable(s.string({ minLength: 1 }))),
  outcome: s.optional(s.nullable(s.enum(EPIC_ACCEPT_CLAIM_OUTCOMES))),
  endedAt: s.optional(s.nullable(s.string({ minLength: 1 }))),
});

/** Explicit human request for a fresh epic acceptance pass on the current watermark. */
export const EPIC_ACCEPT_REQUEST_PAYLOAD_SHAPE = s.object({
  childWatermark: SHA256_DIGEST,
  epicDescHash: SHA256_DIGEST,
  reason: s.optional(s.string()),
});
