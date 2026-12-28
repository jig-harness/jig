// Scope: closed schemas, paths and constants for host-managed agent client
// updates under `<JIG_HOME>/harness/clients/`. Every record read from disk is
// parsed against a closed shape so unknown keys or corrupted state fail closed.
import { isAbsolute, join } from "node:path";
import { DIGEST } from "../digest.ts";
import { processIdentity } from "../proc.ts";
import { harnessDir } from "../record.ts";
import {
  closed,
  flag,
  listOf,
  literal,
  oneOf,
  type Read,
  text,
  that,
  whole,
} from "../shape.ts";
import { TOOL_IDS, TOOLS, type ToolId } from "../tools.ts";

export const CLIENT_STATE_SCHEMA = "jig-client-state/v1";
export const CLIENT_METADATA_SCHEMA = "jig-client-version/v1";
export const ATTEMPT_CLIENT_SCHEMA = "jig-attempt-client-version/v1";
export const CLIENT_PIN_SCHEMA = "jig-client-pin/v1";

/** Default retention window for superseded client versions. */
export const DEFAULT_PRUNE_DAYS = 14;
export const MS_PER_DAY = 86_400_000;

/** Strict version identifier accepted for directory names and records. */
export const CLIENT_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

export const CHECK_NAMES = [
  "sign-in",
  "settings",
  "isolation",
  "smoke",
] as const;
export type ClientCheckName = (typeof CHECK_NAMES)[number];

const absPath = that(
  (value): value is string =>
    typeof value === "string" &&
    value.length <= 4096 &&
    !/\p{Cc}/u.test(value) &&
    isAbsolute(value),
);

const shortText = text(/^[^\0]{1,512}$/u);
const versionText = text(CLIENT_VERSION_RE);
const digestText = text(DIGEST);

const verificationRecord = closed(
  {
    algorithm: oneOf(["sha256", "sha512"]),
    checksum: text(/^[0-9a-f]{64,128}$/),
    source: shortText,
    signatureVerified: flag,
  },
  { signatureKind: oneOf(["gpg", "sigstore", "none"]) },
);
export type VerificationRecord = Read<typeof verificationRecord>;

const helperDigestRecord = closed({
  name: text(/^[A-Za-z0-9._-]{1,64}$/),
  digest: digestText,
});
export type HelperDigest = Read<typeof helperDigestRecord>;

const keptVersionRecord = closed(
  {
    version: versionText,
    dir: absPath,
    program: absPath,
    programDigest: digestText,
    installedAtMs: whole(0),
    verification: verificationRecord,
  },
  {
    lastActiveAtMs: whole(0),
    helperDigests: listOf(helperDigestRecord, 0, 16),
  },
);
export type KeptVersion = Read<typeof keptVersionRecord>;

export const versionMetadataRecord = closed(
  {
    schema: literal(CLIENT_METADATA_SCHEMA),
    tool: oneOf(TOOL_IDS),
    version: versionText,
    dir: absPath,
    program: absPath,
    programDigest: digestText,
    installedAtMs: whole(0),
    verification: verificationRecord,
  },
  { helperDigests: listOf(helperDigestRecord, 0, 16) },
);
export type VersionMetadata = Read<typeof versionMetadataRecord>;

const refusedUpdateRecord = closed({
  version: versionText,
  check: oneOf([...CHECK_NAMES, "fetch", "verify", "switch"]),
  reason: shortText,
  atMs: whole(0),
});
export type RefusedUpdate = Read<typeof refusedUpdateRecord>;

const toolClientStateRecord = closed(
  {
    kept: listOf(keptVersionRecord, 0, 128),
  },
  {
    active: keptVersionRecord,
    previous: keptVersionRecord,
    refused: refusedUpdateRecord,
  },
);
export type ToolClientState = Read<typeof toolClientStateRecord>;

export const clientStateRecord = closed({
  schema: literal(CLIENT_STATE_SCHEMA),
  pruneDays: whole(0),
  tools: closed(
    {},
    {
      "claude-code": toolClientStateRecord,
      codex: toolClientStateRecord,
      antigravity: toolClientStateRecord,
      opencode: toolClientStateRecord,
    },
  ),
});
export type ClientState = Read<typeof clientStateRecord>;

export const attemptClientVersionRecord = closed({
  schema: literal(ATTEMPT_CLIENT_SCHEMA),
  workId: text(/^[A-Za-z0-9._:/-]{1,128}$/),
  attempt: whole(0),
  tool: oneOf(TOOL_IDS),
  clientVersion: versionText,
  programDigest: digestText,
  startedAtMs: whole(0),
});
export type AttemptClientVersion = Read<typeof attemptClientVersionRecord>;

export const clientPinRecord = closed({
  schema: literal(CLIENT_PIN_SCHEMA),
  harness: processIdentity,
  tools: listOf(
    closed(
      {
        tool: oneOf(TOOL_IDS),
        programDigest: digestText,
      },
      { clientVersion: versionText },
    ),
    0,
    16,
  ),
});
export type ClientPin = Read<typeof clientPinRecord>;

/** Root directory for managed agent client versions and state. */
export const clientsDir = (home: string): string =>
  join(harnessDir(home), "clients");

export const pinsDir = (home: string): string => join(clientsDir(home), "pins");

export const statePath = (home: string): string =>
  join(clientsDir(home), "state.json");

export const lockPath = (home: string): string =>
  join(clientsDir(home), "update.lock");

export const attemptsLogPath = (home: string): string =>
  join(clientsDir(home), "attempts.jsonl");

export const checkResultsPath = (home: string): string =>
  join(clientsDir(home), "check-results.jsonl");

const toolClientsDir = (home: string, tool: ToolId): string =>
  join(clientsDir(home), tool);

export const toolVersionsDir = (home: string, tool: ToolId): string =>
  join(toolClientsDir(home, tool), "versions");

export const toolStagingDir = (home: string, tool: ToolId): string =>
  toolClientsDir(home, tool);

export const STAGING_PREFIX = ".staging-";
export const METADATA_FILE = "metadata.json";

/** Whether `id` is the OpenAI/Codex managed tool. */
export const isCodexTool = (id: ToolId): boolean =>
  TOOLS[id].provider === "openai";
