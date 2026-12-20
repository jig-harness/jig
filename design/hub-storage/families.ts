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
  "chat-link": {
    name: "chat-link",
    entity: "Chat user in a workspace, in the directory partition",
    binding: "The linked principal",
    body: "The Slack workspace, optional enterprise, chat user, verified forge login, linked principal, link time and optional revocation time",
    bodyFields: [
      "workspaceId",
      "enterpriseId",
      "chatUserId",
      "forgeLogin",
      "principalId",
      "linkedAtMs",
      "revokedAtMs",
    ],
    writers: ["OP-EXT-02"],
    readers: ["OP-EXT-02"],
  },
} as const satisfies Record<string, EventFamily>;
