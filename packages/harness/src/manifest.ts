// Scope: the signed release manifest: which harness build, operations and
// agent plugins were tested together. It is believed only when the key the
// person trusted at the first install signed it, and only when this harness
// implements everything it promises.
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { canonicalJson, DIGEST, digestOf } from "./digest.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
} from "./refusal.ts";
import {
  closed,
  listOf,
  literal,
  oneOf,
  parseJson,
  text,
  whole,
  type Read,
} from "./shape.ts";
import { TOOL_IDS } from "./tools.ts";

export const MANIFEST_SCHEMA = "jig-release-manifest/v1";

/** The version of the hosted hub protocol this harness speaks. */
export const PROTOCOL = 1;

/**
 * The operations this harness implements, by their protocol names:
 * `owner.duty` has no duty with a complete typed output contract yet, and
 * local admission is not part of this release.
 */
export const OPERATIONS = [
  "harness.handshake",
  "pickup.execute",
  "conflict.resolve",
  "review.respond",
  "ci.repair",
  "followup.execute",
  "worker.evidence.refresh",
  "worker.cancel",
] as const;

const NAME = /^[a-z][a-z0-9.-]{0,63}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const digest = text(DIGEST);

const MANIFEST = closed({
  sequence: whole(1),
  protocolVersion: whole(1),
  harness: closed({
    version: text(VERSION),
    operations: listOf(text(NAME), 1),
    builds: listOf(closed({ platform: text(NAME), digest }), 1),
  }),
  tools: listOf(
    closed({
      id: oneOf(TOOL_IDS),
      pluginVersion: text(VERSION),
      pluginDigest: digest,
      requires: listOf(text(NAME)),
    }),
  ),
});

const MANIFEST_FILE = closed({
  schema: literal(MANIFEST_SCHEMA),
  manifest: MANIFEST,
  signature: closed({
    algorithm: literal("ed25519"),
    keyId: digest,
    value: text(/^[A-Za-z0-9+/]{86}==$/),
  }),
});

export type ReleaseManifest = Read<typeof MANIFEST>;

/** What a release signature covers: the schema name, a newline and the canonical manifest. */
export const signedBytes = (manifest: unknown): Buffer =>
  Buffer.from(`${MANIFEST_SCHEMA}\n${canonicalJson(manifest)}`, "utf8");

export interface TrustedKey {
  /** The key's base64 SPKI DER form, as the installation record keeps it. */
  readonly text: string;
  readonly id: string;
  readonly key: KeyObject;
}

/** An Ed25519 public key written as base64 SPKI DER, with or without PEM's first and last lines. */
export function trustedKey(written: string): Outcome<TrustedKey> {
  const body = written
    .replace(/-----(?:BEGIN|END) PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const exact = key.export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || !exact.equals(der))
      return incompatible("the trusted key is not an Ed25519 public key");
    return ok({ text: exact.toString("base64"), id: digestOf(exact), key });
  } catch (error) {
    return incompatible(
      `the trusted key is not a public key (${errorName(error)})`,
    );
  }
}

const hasRepeats = (names: readonly string[]): boolean =>
  new Set(names).size !== names.length;

/** Why a correctly signed manifest still does not describe this harness. */
function contentProblem(manifest: ReleaseManifest): string | undefined {
  const { harness, tools } = manifest;
  if (manifest.protocolVersion !== PROTOCOL)
    return `the release speaks protocol ${manifest.protocolVersion}, this harness ${PROTOCOL}`;
  if (
    hasRepeats(harness.operations) ||
    hasRepeats(harness.builds.map((b) => b.platform)) ||
    hasRepeats(tools.map((t) => t.id))
  )
    return "the release manifest names an operation, platform or tool twice";
  const known: readonly string[] = OPERATIONS;
  const foreign = harness.operations.find((name) => !known.includes(name));
  if (foreign !== undefined)
    return `the release promises ${foreign}, which this harness does not implement`;
  const short = tools.find((tool) =>
    tool.requires.some((name) => !harness.operations.includes(name)),
  );
  return short === undefined
    ? undefined
    : `the ${short.id} plugin needs an operation the release does not have`;
}

/** The manifest in `bytes` when `trusted` signed it and this harness can honour it. */
export function readManifest(
  bytes: Uint8Array,
  trusted: TrustedKey,
): Outcome<ReleaseManifest> {
  let text: string;
  try {
    // A byte order mark stays in the text, where it is no JSON.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (error) {
    return incompatible(
      `the release manifest is not UTF-8 (${errorName(error)})`,
    );
  }
  const parsed = parseJson(text, MANIFEST_FILE, "manifest");
  if (!parsed.ok)
    return incompatible(`the release manifest is not valid at ${parsed.at}`);
  const { manifest, signature } = parsed.value;
  if (signature.keyId !== trusted.id)
    return incompatible("the release manifest is signed by another key");
  if (
    !verify(
      null,
      signedBytes(manifest),
      trusted.key,
      Buffer.from(signature.value, "base64"),
    )
  )
    return incompatible("the release manifest's signature is wrong");
  const problem = contentProblem(manifest);
  return problem === undefined ? ok(manifest) : incompatible(problem);
}

/** The digest the release gives the harness for `platform`. */
export function buildDigest(
  manifest: ReleaseManifest,
  platform: string,
): Outcome<string> {
  const build = manifest.harness.builds.find((b) => b.platform === platform);
  return build === undefined
    ? incompatible(`the release has no harness for ${platform}`)
    : ok(build.digest);
}

/** A refusal when the installed release does not have `operation`. */
export const operationProblem = (
  manifest: ReleaseManifest,
  operation: string,
): Refusal | undefined =>
  manifest.harness.operations.includes(operation)
    ? undefined
    : incompatible(`the installed release does not have ${operation}`);
