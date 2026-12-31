/**
 * Which standalone harness may run: the installation record, the signed
 * release manifest, and what each must say before the launcher starts
 * anything. Both formats are described in
 * [RECORDS.md](../RECORDS.md#the-standalone-harness-installation).
 *
 * The installer checks a release's signature before it writes the record, so
 * the record is what this machine trusts. The launcher checks the files
 * against it, and the manifest's signature against the key it names, again
 * before every start. Nothing here uses the network.
 */
import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../shared/agent-harness/port.ts";
import { jigHome } from "../shared/jig-home.ts";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import { type Infer, matches, s, type Shape } from "../shared/shapes.ts";
import { trustedDigest, trustedText } from "./standalone-harness-files.ts";

/** The version of the messages this launcher and the harness exchange. */
export const PROTOCOL_VERSION = 1;
export const DIGEST = /^sha256:[a-f0-9]{64}$/;
export const OPERATION = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
/** What the launcher itself asks of any harness. */
const HANDSHAKE = "harness.handshake";
const MANIFEST_SCHEMA = "jig-release-manifest/v1";
const RECORD_SCHEMA = "jig-harness-installation/v1";

const CLOSED = { additionalProperties: false } as const;
/** No list in either file comes near this length. */
const MOST = { maxItems: 64 } as const;
const digest = s.string({ pattern: DIGEST.source });
const operation = s.string({ pattern: OPERATION.source, maxLength: 64 });
const label = s.string({ minLength: 1, maxLength: 128 });
/** A path, or the name or address of a forge. */
const location = s.string({ minLength: 1, maxLength: 4096 });
/** A directory name an installation accepts as installed dependencies. */
const dependencyDir = s.string({
  pattern: /^(?!\.{1,2}$)(?!\.[gG][iI][tT]$)[A-Za-z0-9._-]{1,64}$/.source,
});
/** The version of a client that `jig clients` put in use, in the harness's form. */
const clientVersion = s.string({
  pattern: /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.source,
});
const sequence = s.integer({ minimum: 1 });
/** The agent tools this launcher knows. */
const KNOWN_TOOLS: readonly string[] = [CLAUDE_CODE_RUNTIME, CODEX_RUNTIME];
/**
 * A tool's name: lower-case letters and digits, in words joined by single
 * hyphens, a letter first. A later release may list a tool this launcher does
 * not know. Its entry is held to the same form as any other, and then nothing
 * but its name is read: `isKnown` passes it over.
 */
const toolName = s.string({
  pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.source,
  maxLength: 64,
});
const isKnown = (tool: { id: string }): boolean =>
  KNOWN_TOOLS.includes(tool.id);

const MANIFEST = s.object(
  {
    schema: s.literal(MANIFEST_SCHEMA),
    manifest: s.object(
      {
        sequence,
        protocolVersion: s.integer({ minimum: 1 }),
        harness: s.object(
          {
            version: label,
            operations: s.array(operation, {
              ...MOST,
              minItems: 1,
              uniqueItems: true,
            }),
            builds: s.array(s.object({ platform: label, digest }, CLOSED), {
              ...MOST,
              minItems: 1,
            }),
          },
          CLOSED,
        ),
        tools: s.array(
          s.object(
            {
              id: toolName,
              pluginVersion: label,
              pluginDigest: digest,
              requires: s.array(operation, MOST),
            },
            CLOSED,
          ),
          MOST,
        ),
      },
      CLOSED,
    ),
    signature: s.object(
      {
        algorithm: s.literal("ed25519"),
        keyId: digest,
        value: s.string({ minLength: 1, maxLength: 128 }),
      },
      CLOSED,
    ),
  },
  CLOSED,
);

/** The installation record. A test holds its fields to those the harness reads and writes. */
export const INSTALLATION_RECORD = s.object(
  {
    schema: s.literal(RECORD_SCHEMA),
    sequence,
    harness: s.object({ path: location, digest, version: label }, CLOSED),
    manifest: s.object({ path: location, digest }, CLOSED),
    trustedKey: s.string({ minLength: 1, maxLength: 1024 }),
    tools: s.array(
      s.object(
        {
          id: toolName,
          pluginRoot: location,
          program: location,
          programDigest: digest,
          clientVersion: s.optional(clientVersion),
        },
        CLOSED,
      ),
      MOST,
    ),
    programs: s.object({ git: location, gh: s.optional(location) }, CLOSED),
    forges: s.array(
      s.object({ host: location, apiBase: location }, CLOSED),
      MOST,
    ),
    dependencyDirs: s.optional(
      s.array(dependencyDir, { ...MOST, uniqueItems: true }),
    ),
  },
  CLOSED,
);

type Signed = Infer<typeof MANIFEST>;
type Manifest = Signed["manifest"];
type InstallationRecord = Infer<typeof INSTALLATION_RECORD>;

type Checked<T> = Outcome<T, "version-incompatible">;

const refused = (reason: string, cause?: unknown): Checked<never> =>
  failed("version-incompatible", reason, cause);

/** A harness the caller names itself, with what it must be. */
export interface NamedHarness {
  path: string;
  digest: string;
  manifestPath: string;
  trustedKey: string;
}

/** The harness one start expects, from the record or from the caller. */
interface Expected extends NamedHarness {
  record: InstallationRecord;
}

/** A harness whose files were checked, ready for the handshake. */
export interface VerifiedHarness {
  path: string;
  digest: string;
  manifestDigest: string;
  pluginRoot?: string;
}

/** Where the installer writes the installation record. */
export function recordPath(env: NodeJS.ProcessEnv): string {
  return join(jigHome(env), "harness", "installation.json");
}

/** The trusted file's JSON held to a closed shape, with the digest of its bytes; no reason quotes what it holds. */
function readShape<S extends Shape>(
  what: string,
  path: string,
  cwd: string,
  shape: S,
): Checked<{ value: Infer<S>; digest: string }> {
  const read = trustedText(what, path, cwd);
  if (!read.ok) return refused(read.failure.reason, read.failure.cause);
  const parsed = attempt("invalid", what, (): unknown =>
    JSON.parse(read.value.text),
  );
  if (!parsed.ok)
    return refused(`${what} ${path} is not JSON`, parsed.failure.cause);
  return matches(shape, parsed.value)
    ? ok({ value: parsed.value as Infer<S>, digest: read.value.digest })
    : refused(`${what} ${path} is not in the form this launcher reads`);
}

/** The harness the installation record names. */
function recorded(env: NodeJS.ProcessEnv, cwd: string): Checked<Expected> {
  const read = readShape(
    "the installation record",
    recordPath(env),
    cwd,
    INSTALLATION_RECORD,
  );
  if (!read.ok) return read;
  const record = read.value.value;
  return ok({
    path: record.harness.path,
    digest: record.harness.digest,
    manifestPath: record.manifest.path,
    trustedKey: record.trustedKey,
    record,
  });
}

/** JSON with every object's keys sorted and no whitespace: the form that is signed. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const fields = value as Record<string, unknown>;
  const body = Object.keys(fields)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`);
  return `{${body.join(",")}}`;
}

/** The bytes a canonical base64 text holds, or `null` for any other text. */
function fromBase64(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** The key releases are checked with, and the digest a signature names it by. */
interface TrustedKey {
  key: KeyObject;
  keyId: string;
}

/** The Ed25519 public key in its base64 SPKI DER form, or why it is none. */
function readKey(text: string): Checked<TrustedKey> {
  const der = fromBase64(text);
  if (der === null) return refused("the trusted key is not base64");
  const read = attempt("invalid", "the trusted key", () =>
    createPublicKey({ key: der, format: "der", type: "spki" }),
  );
  if (!read.ok)
    return refused(
      "the trusted key cannot be read as a public key",
      read.failure.cause,
    );
  return read.value.asymmetricKeyType === "ed25519"
    ? ok({
        key: read.value,
        keyId: `sha256:${createHash("sha256").update(der).digest("hex")}`,
      })
    : refused("the trusted key is not an Ed25519 key");
}

/** Why the manifest does not count as signed with the trusted key, or `null`. */
function signatureProblem(
  signed: Signed,
  { key, keyId }: TrustedKey,
): string | null {
  if (signed.signature.keyId !== keyId)
    return "the release manifest is signed with a key this machine does not trust";
  const signature = fromBase64(signed.signature.value);
  const body = `${MANIFEST_SCHEMA}\n${canonicalJson(signed.manifest)}`;
  return signature !== null &&
    verify(null, Buffer.from(body, "utf8"), key, signature)
    ? null
    : "the release manifest's signature does not verify with the trusted key";
}

/**
 * Why the manifest is not the release the record was written for, or `null`.
 * For a harness the caller named no record was read here; the harness holds
 * itself to the record at the handshake.
 */
function recordProblem(
  manifest: Manifest,
  manifestDigest: string,
  record: InstallationRecord | null,
): string | null {
  if (record === null) return null;
  if (manifestDigest !== record.manifest.digest)
    return `the release manifest ${record.manifest.path} has the digest ${manifestDigest}, and the installation record names ${record.manifest.digest}`;
  if (
    manifest.sequence !== record.sequence ||
    manifest.harness.version !== record.harness.version
  )
    return "the installation record and the release manifest name different releases";
  return null;
}

/** Why the manifest has no tested build for this machine with that digest, or `null`. */
function buildProblem(manifest: Manifest, digest: string): string | null {
  if (manifest.protocolVersion !== PROTOCOL_VERSION)
    return `the installed harness speaks protocol version ${manifest.protocolVersion}, and this plugin speaks ${PROTOCOL_VERSION}`;
  const platform = `${process.platform}-${process.arch}`;
  const builds = manifest.harness.builds.filter((b) => b.platform === platform);
  if (builds.length !== 1)
    return `the release manifest does not name one harness build for ${platform}`;
  return builds[0]?.digest === digest
    ? null
    : `the release manifest names another harness build for ${platform} than the one expected`;
}

/**
 * The agent tools this plugin copy was installed for, by the path the record
 * gives each: none when the record does not know this copy (an agent tool
 * updated the plugin into another directory) or when the caller named the
 * harness itself.
 */
function ownTools(record: InstallationRecord, own: string): string[] {
  return record.tools
    .filter(isKnown)
    .filter((tool) => {
      const root = attempt("missing", tool.id, () =>
        realpathSync(tool.pluginRoot),
      );
      return root.ok && root.value === own;
    })
    .map((tool) => tool.id);
}

/** Why the harness was installed for no agent tool this launcher knows, or `null`. */
function toolProblem({ tools }: InstallationRecord): string | null {
  return tools.length === 0 || tools.some(isKnown)
    ? null
    : `the harness was installed for ${tools.map((tool) => tool.id).join(" and ")}, and this launcher knows only ${KNOWN_TOOLS.join(" and ")}`;
}

/**
 * Why the harness does not offer every operation this start needs, or `null`:
 * the handshake, what the caller names, and what the manifest says this
 * plugin needs. A copy the record does not know is held to what the plugin of
 * every known tool in the manifest needs, which can only ask for more.
 */
function operationsProblem(
  manifest: Manifest,
  own: readonly string[],
  required: readonly string[],
): string | null {
  const pinned = manifest.tools
    .filter(isKnown)
    .filter((tool) => own.length === 0 || own.includes(tool.id));
  const unpinned = own.filter((id) => !pinned.some((tool) => tool.id === id));
  if (unpinned.length > 0)
    return `the release manifest pins no plugin for ${unpinned.join(" and ")}`;
  const needed = new Set([
    HANDSHAKE,
    ...required,
    ...pinned.flatMap((tool) => tool.requires),
  ]);
  const missing = [...needed].filter(
    (operation) => !manifest.harness.operations.includes(operation),
  );
  return missing.length === 0
    ? null
    : `the installed harness does not offer ${missing.join(", ")}`;
}

/**
 * The harness this start may use: the one the caller names, else the one the
 * installation record names, with every file checked. No other place is
 * searched. An explicit pin must match the installation record before any
 * process starts. What the
 * manifest says counts only once its bytes are the recorded ones and its
 * signature holds.
 */
export function verifyHarness(
  named: NamedHarness | undefined,
  required: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Checked<VerifiedHarness> {
  const found = recorded(env, cwd);
  if (!found.ok) return found;
  const { path, digest, manifestPath, trustedKey, record } = found.value;
  if (
    named !== undefined &&
    (named.path !== path ||
      named.digest !== digest ||
      named.manifestPath !== manifestPath ||
      named.trustedKey !== trustedKey)
  )
    return refused("the named harness does not match the installation record");
  const read = readShape("the release manifest", manifestPath, cwd, MANIFEST);
  if (!read.ok) return read;
  const { value: signed, digest: manifestDigest } = read.value;
  const key = readKey(trustedKey);
  if (!key.ok) return key;
  const pluginRoot = realpathSync(join(import.meta.dir, ".."));
  const own = ownTools(record, pluginRoot);
  const problem =
    recordProblem(signed.manifest, manifestDigest, record) ??
    signatureProblem(signed, key.value) ??
    buildProblem(signed.manifest, digest) ??
    toolProblem(record) ??
    operationsProblem(signed.manifest, own, required);
  if (problem !== null) return refused(problem);
  const binary = trustedDigest("the harness", path, cwd);
  if (!binary.ok) return refused(binary.failure.reason, binary.failure.cause);
  return binary.value === digest
    ? ok({
        path,
        digest,
        manifestDigest,
        ...(own.length === 0 ? {} : { pluginRoot }),
      })
    : refused(
        `the harness ${path} has the digest ${binary.value}, and ${digest} is the one that was installed`,
      );
}

/** A downloaded release folder and the file holding the key its signer published. */
export interface ReleaseFolder {
  folder: string;
  keyFile: string;
}

/**
 * The program of a release folder nothing has installed yet, checked by this
 * launcher before it runs: the manifest's signature with the key in
 * `keyFile`, and this platform's program against the digest the manifest
 * signs. The program's own installer checks the same again; this check does
 * not trust it to, so a program swapped in the folder never runs.
 */
export function verifyRelease(
  { folder, keyFile }: ReleaseFolder,
  cwd: string,
  required: readonly string[] = [],
): Checked<VerifiedHarness> {
  const keyText = trustedText("the release's key file", keyFile, cwd);
  if (!keyText.ok)
    return refused(keyText.failure.reason, keyText.failure.cause);
  const key = readKey(keyText.value.text.trim());
  if (!key.ok) return key;
  const read = readShape(
    "the release manifest",
    join(folder, "manifest.json"),
    cwd,
    MANIFEST,
  );
  if (!read.ok) return read;
  const { value: signed, digest: manifestDigest } = read.value;
  const platform = `${process.platform}-${process.arch}`;
  const path = join(folder, `jig-${platform}`);
  const binary = trustedDigest("the release's program", path, cwd);
  if (!binary.ok) return refused(binary.failure.reason, binary.failure.cause);
  const problem =
    signatureProblem(signed, key.value) ??
    buildProblem(signed.manifest, binary.value) ??
    operationsProblem(signed.manifest, [], required);
  return problem === null
    ? ok({ path, digest: binary.value, manifestDigest })
    : refused(problem);
}
