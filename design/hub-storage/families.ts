/**
 * The shared `event_record` family registry: every closed, versioned body,
 * the entity and binding it uses, and the registered operations that write
 * and read it. Storage writers name their entry from here and the freeze
 * gate checks the README table and every mapped event against it.
 */
export interface EventFamily {
  readonly name: string;
  readonly entity: string;
  readonly binding: string;
  readonly body: string;
  readonly bodyFields: readonly string[];
  readonly writers: readonly string[];
  readonly readers: readonly string[];
}

export const EVENT_FAMILIES = {
  approval: {
    name: "approval",
    entity: "Pull, in its repository partition",
    binding: "The pull",
    body: "The forge's approval evidence for one source revision: decision, requirements digest and review events",
    bodyFields: ["decision", "requirementsDigest", "events"],
    writers: ["OP-SRC-06", "OP-SRC-03"],
    readers: ["OP-SRC-03", "OP-SRC-06"],
  },
  breaker: {
    name: "breaker",
    entity: "Registered outbound key, in the work partition",
    binding: "Immutable registration",
    body: "Recovery epoch, probe generation, backoff step and one hold state",
    bodyFields: ["recoveryEpoch", "probeGeneration", "backoffStep", "state"],
    writers: ["OP-SRC-03", "OP-SRC-04", "OP-EXT-01", "OP-EXT-03"],
    readers: ["OP-ID-12"],
  },
  delivery: {
    name: "delivery",
    entity: "Authenticated payload identity, in the source's partition",
    binding: "The source target",
    body: "The body digest, authenticated payload identity, the pending refresh or sealed body, and the diagnostic provider delivery ID",
    bodyFields: [
      "bodyDigest",
      "authenticatedIdentity",
      "providerDeliveryId",
      "pendingRefresh",
      "sealedBody",
    ],
    writers: ["OP-SRC-01", "OP-SRC-02"],
    readers: ["OP-SRC-01", "OP-SRC-02", "OP-SRC-03"],
  },
  "offered-scope": {
    name: "offered-scope",
    entity: "Acceptance work, in the work partition",
    binding: "The work's evidence revision",
    body: "The scope event identity and revision, criteria digest and required pulls the offer carried",
    bodyFields: ["scope", "revision", "criteriaDigest", "requiredPulls"],
    writers: ["OP-HOST-15"],
    readers: ["OP-HOST-07"],
  },
  "published-verdict": {
    name: "published-verdict",
    entity: "Acceptance work, in the work partition",
    binding: "The work's evidence revision",
    body: "The disposition and its settlement time",
    bodyFields: ["disposition", "settledAtMs"],
    writers: ["OP-HOST-15", "OP-HOST-07"],
    readers: ["OP-HOST-07", "OP-HOST-15"],
  },
  join: {
    name: "join",
    entity: "Join attempt, in the directory partition",
    binding: "The join's hashed poll token",
    body: "The poll token hash, challenge, key fingerprint, attempt count, expiry and approval status",
    bodyFields: [
      "pollTokenHash",
      "challenge",
      "keyFingerprint",
      "attempts",
      "expiresAtMs",
      "status",
    ],
    writers: ["OP-ID-02", "OP-ID-03"],
    readers: ["OP-ID-04", "OP-ID-05"],
  },
  enrollment: {
    name: "enrollment",
    entity: "Host, in the directory partition",
    binding: "The host's enrollment generation",
    body: "The host ID, credential hash, key fingerprint, boot, approved scope and grant revision",
    bodyFields: [
      "hostId",
      "credentialHash",
      "keyFingerprint",
      "boot",
      "scope",
      "grantRevision",
    ],
    writers: ["OP-ID-05", "OP-ID-06", "OP-ID-07"],
    readers: ["OP-ID-08", "OP-ID-09"],
  },
  revocation: {
    name: "revocation",
    entity: "Join ID or host, in the directory partition",
    binding: "The enrollment generation or token identity",
    body: "The reason, first revocation time, prior status and propagation obligations",
    bodyFields: ["reason", "revokedAtMs", "priorStatus", "propagation"],
    writers: ["OP-ID-08", "OP-ID-09", "OP-ID-13"],
    readers: ["OP-ID-09", "OP-ID-13"],
  },
  audit: {
    name: "audit",
    entity: "Directory subject or operation, in the directory partition",
    binding: "The operation's identity",
    body: "The actor, action, target, decision, time and resulting revision",
    bodyFields: [
      "actor",
      "action",
      "target",
      "decision",
      "recordedAtMs",
      "revision",
    ],
    writers: ["OP-ID-03", "OP-ID-08", "OP-ID-09", "OP-ID-13"],
    readers: ["OP-ID-09", "OP-ID-13"],
  },
  "connector-hint": {
    name: "connector-hint",
    entity: "Source target, in its source partition",
    binding: "The target",
    body: "The fact families one connector report stated without confirmation, with its revision and coverage",
    bodyFields: [
      "kind",
      "sourceRevision",
      "coverage",
      "factFamilies",
      "evidenceRevision",
    ],
    writers: ["OP-SRC-05", "OP-SRC-06", "OP-SRC-07"],
    readers: [],
  },
  "trusted-confirmation": {
    name: "trusted-confirmation",
    entity: "Source target, in its source partition",
    binding: "The target",
    body: "The fact families one governed read confirmed, with the revision the hub allocated and the watermark the read started from",
    bodyFields: [
      "kind",
      "sourceRevision",
      "coverage",
      "factFamilies",
      "evidenceRevision",
      "sourceUpdatedAtMs",
      "capturedWatermark",
    ],
    writers: ["OP-SRC-03", "OP-SRC-04"],
    readers: ["OP-SRC-03", "OP-SRC-04"],
  },
  "coverage-gap": {
    name: "coverage-gap",
    entity:
      "Source target, or the whole scope of a scan, in its source partition",
    binding: "The target",
    body: "Whether the gap is open, why nobody could read the target, the earliest retry time and the target's watermark when the gap was written",
    bodyFields: ["status", "reason", "holdUntilAtMs", "watermark"],
    writers: ["OP-SRC-03", "OP-SRC-04", "OP-SRC-08"],
    readers: ["OP-SRC-03", "OP-SRC-04"],
  },
  link: {
    name: "link",
    entity:
      "Item, producer, source scope and fact family, in the item's partition",
    binding: "The item",
    body: "One change to a producer's set of links: the whole set it now asserts and what it retracted",
    bodyFields: [
      "producer",
      "scope",
      "factFamily",
      "sourceRevision",
      "asserted",
      "retracted",
    ],
    writers: ["OP-SRC-03", "OP-SRC-04", "OP-SRC-05", "OP-SRC-08"],
    readers: [],
  },
  "inventory-scan": {
    name: "inventory-scan",
    entity: "Scan boundary ID, in the source partition",
    binding: "The canonical scope",
    body: "The scope, grant, baseline and lifetime of one scan boundary, and when its enumeration closed",
    bodyFields: [
      "scope",
      "grantRevision",
      "baselineEvidenceRevision",
      "issuedAtMs",
      "expiresAtMs",
      "completedAtMs",
    ],
    writers: ["OP-SRC-08"],
    readers: ["OP-SRC-08"],
  },
  "inventory-page": {
    name: "inventory-page",
    entity:
      "Scan boundary ID, in the source partition, with the page sequence as revision",
    binding: "The canonical scope",
    body: "The source IDs one page named, its declared total and whether it closes the enumeration",
    bodyFields: ["totalPages", "complete", "presentIds"],
    writers: ["OP-SRC-08"],
    readers: ["OP-SRC-08"],
  },
  "inventory-deletion": {
    name: "inventory-deletion",
    entity: "Item, in its source partition",
    binding: "The scan boundary ID",
    body: "The marker of a row a scan missed and a direct read found absent",
    bodyFields: [
      "scanBoundaryId",
      "grantRevision",
      "sourceRevision",
      "evidenceRevision",
      "verifiedAtMs",
      "hubVerificationDigest",
    ],
    writers: ["OP-SRC-08"],
    readers: ["OP-SRC-05", "OP-SRC-06", "OP-SRC-08"],
  },
} as const satisfies Record<string, EventFamily>;
