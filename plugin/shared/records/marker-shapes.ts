/** Structural payloads of stable JSON markers, including earlier claim markers without an attempt. */
import { s } from "../shapes.ts";

export const CLAIM_OUTCOMES = ["claimed", "released", "unresolved"] as const;
/**
 * A claim a person started ahead of the item's open blockers: their reason,
 * the identity the claim acted as, the override's attempt id, and each open
 * blocker's key and state as the claim read them (`null` for one it could
 * not read or whose shared visibility is unverified); `preflight` is the
 * repository's preflight refusal for blockers it cleared.
 */
export const CLAIM_OVERRIDE_SHAPE = s.object({
  attempt: s.optional(s.string()),
  reason: s.string(),
  person: s.string(),
  blockers: s.array(
    s.object({ key: s.string(), state: s.nullable(s.string()) }),
  ),
  preflight: s.optional(s.string()),
});
export const CLAIM_MARKER_PAYLOAD_SHAPE = s.object({
  // Earlier readers ignore a malformed attempt, so its presence does not govern acceptance.
  attempt: s.optional(s.unknown()),
  session: s.string(),
  branch: s.string(),
  claimant: s.string(),
  // A record for people, shaped as CLAIM_OVERRIDE_SHAPE: like a malformed attempt, it never governs acceptance.
  override: s.optional(s.unknown()),
});
export const CLAIM_OUTCOME_PAYLOAD_SHAPE = s.object({
  attempt: s.string(),
  outcome: s.enum(CLAIM_OUTCOMES),
});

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

/** A rearm request binds the label to a stopped ledger or the head of an initial arm. */
export const REARM_REQUEST_PAYLOAD_SHAPE = s.object({
  label: s.string(),
  stopComment: s.nullable(s.integer()),
  armHead: s.optional(s.unknown()),
  requestId: s.optional(s.unknown()),
  reason: s.optional(s.unknown()),
  needsPerson: s.optional(s.unknown()),
  failureStop: s.optional(s.unknown()),
  failureGeneration: s.optional(s.unknown()),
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
  stoodDown: s.optional(s.unknown()),
});

/** Explicit human request for a fresh epic acceptance pass on the current watermark. */
export const EPIC_ACCEPT_REQUEST_PAYLOAD_SHAPE = s.object({
  childWatermark: SHA256_DIGEST,
  epicDescHash: SHA256_DIGEST,
  reason: s.optional(s.string()),
});
