// Scope: the signed release list (the release manifest): which parts were
// tested together, each with its version, source commit and files. It is
// believed only when the key the person trusted at the first install signed
// it. What it says and how it is signed: plugin/RECORDS.md.
//
// Reading a list and running the set it names are two questions. A release up
// to eight weeks older reads the newest list, so `readManifest` passes over
// what it does not know. `fitProblem` holds the set that runs here, or that
// its own program installs, to what this program implements.
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { canonicalJson, DIGEST, digestOf } from "./digest.ts";
import { operations } from "./operations.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
} from "./refusal.ts";
import {
  closed,
  fields,
  listOf,
  literal,
  open,
  parseJson,
  type Read,
  type Reader,
  text,
  that,
  whole,
} from "./shape.ts";

const FAMILY = "jig-release-manifest/v";
/** The number of the list's format: another one is a list this reader must not guess at. */
const FORMAT = 2;
export const MANIFEST_SCHEMA = `${FAMILY}${FORMAT}` as const;

/** The version of the hosted hub protocol this harness speaks. */
export const PROTOCOL = 1;

/** How large the list's file may be, and the key's. The launcher reads no more either. */
export const RELEASE_TEXT_MAX = 1024 * 1024;

/** An operation: a name of the hub's protocol, or `skill.<skill>.<script>`. */
const OPERATION = /^[a-z][a-z0-9_-]{0,63}(?:\.[a-z0-9][a-z0-9_-]{0,63}){1,3}$/;
const VERSION =
  /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** One file's name in a release folder: no path, and never the list itself. */
const FILE_NAME = /^(?!manifest\.json$)[a-z0-9][a-z0-9._-]{0,127}$/;
const PLATFORM = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
const TOOL = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MOST_OPERATIONS = 1024;

const digest = text(DIGEST);
const version = that(
  (value): value is string =>
    typeof value === "string" && value.length <= 64 && VERSION.test(value),
);

/** A day of the calendar. Ages are counted in whole days, so a list holds no time. */
export const day = that((value): value is string => {
  if (typeof value !== "string") return false;
  const parts = /^(\d{4})-(?!00)(\d{2})-(?!00)(\d{2})$/.exec(value);
  if (parts === null) return false;
  const [year = 0, month = 0, day = 0] = parts.slice(1).map(Number);
  // A day past the month's end becomes its last one, which is another text.
  return Temporal.PlainDate.from({ year, month, day }).toString() === value;
});

/**
 * Where a file is published: over TLS, in the one spelling that every program
 * that fetches reads alike. Its digest decides what it is.
 */
const address = that((value): value is string => {
  if (
    typeof value !== "string" ||
    !/^https:[!-~]{1,2042}$/.test(value) ||
    !URL.canParse(value)
  )
    return false;
  const url = new URL(value);
  return (
    url.href === value &&
    url.username + url.password === "" &&
    !value.includes("#")
  );
});

const FILE = open(
  { name: text(FILE_NAME), digest, size: whole(1) },
  { platform: text(PLATFORM), url: address },
);

/** What the list says of every part. */
const PART = {
  version,
  commit: text(COMMIT),
  /** Two builds of one version of Bun can differ, so its revision is named too. */
  bun: open({ version, revision: text(COMMIT) }),
  firstReleased: day,
  files: listOf(FILE, 1),
};
/** A part that is a folder: its one archive, and the digest of the folder it unpacks to. */
const FOLDER = { ...PART, tree: digest };
const FOLDER_PART = open(FOLDER);
/** A product, with the newest release that asked its users to act, this one included. */
const PRODUCT = open({ version }, { actionRelease: whole(1) });

const MANIFEST = open(
  {
    sequence: whole(1),
    date: day,
    protocolVersion: whole(1),
    operations: listOf(text(OPERATION), 1, MOST_OPERATIONS),
    products: open({ plugin: PRODUCT, harness: PRODUCT }, { hub: PRODUCT }),
    parts: open(
      {
        plugin: open({
          ...FOLDER,
          tools: listOf(text(TOOL), 1),
          requires: listOf(text(OPERATION), 1, MOST_OPERATIONS),
        }),
        jig: open(PART),
        dispatcher: FOLDER_PART,
      },
      {
        hub: FOLDER_PART,
        dashboard: FOLDER_PART,
        front: FOLDER_PART,
        integration: FOLDER_PART,
      },
    ),
  },
  { hub: open({ databaseForm: whole(1), oldestRelease: whole(1) }) },
);

/** The file around the list is closed: no signature covers what stands here. */
const MANIFEST_FILE = closed({
  schema: literal(MANIFEST_SCHEMA),
  manifest: fields,
  signature: closed({
    algorithm: literal("ed25519"),
    keyId: digest,
    value: text(/^[A-Za-z0-9+/]{86}==$/),
  }),
});

export type ReleaseManifest = Read<typeof MANIFEST>;
type Parts = ReleaseManifest["parts"];
export type PartName = keyof Parts;
export type ReleasedFile = Read<typeof FILE>;

/** The hub's own parts. A list names all four or none. */
export const HUB_PARTS = ["hub", "dashboard", "front", "integration"] as const;

/** What a release signature covers: the schema name, a newline and the canonical list. */
export const signedBytes = (manifest: unknown): Buffer =>
  Buffer.from(`${MANIFEST_SCHEMA}\n${canonicalJson(manifest)}`, "utf8");

/** The list's file: one line, so that one content has one digest. */
export const manifestText = (
  manifest: unknown,
  signature: { readonly keyId: string; readonly value: string },
): string =>
  `${canonicalJson({
    schema: MANIFEST_SCHEMA,
    manifest,
    signature: { algorithm: "ed25519", ...signature },
  })}\n`;

export interface TrustedKey {
  /** The key's base64 SPKI DER form, as the installation record keeps it. */
  readonly text: string;
  readonly id: string;
  readonly key: KeyObject;
}

/** An Ed25519 public key in its one written form: canonical base64 of its SPKI DER, on one line. */
export function trustedKey(written: string): Outcome<TrustedKey> {
  const line = written.replace(/\n$/, "");
  const der = Buffer.from(line, "base64");
  if (der.toString("base64") !== line)
    return incompatible(
      "the trusted key is not one line of base64, as a release's own release.pub has it",
    );
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const exact = key.export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || !exact.equals(der))
      return incompatible("the trusted key is not an Ed25519 public key");
    return ok({ text: line, id: digestOf(exact), key });
  } catch (error) {
    return incompatible(
      `the trusted key is not a public key (${errorName(error)})`,
    );
  }
}

const hasRepeats = (names: readonly string[]): boolean =>
  new Set(names).size !== names.length;

/** Every part the list names, with its name. */
const namedParts = ({ parts }: ReleaseManifest) =>
  (Object.keys(parts) as PartName[]).flatMap((name) => {
    const part = parts[name];
    return part === undefined ? [] : [{ name, part }];
  });

/** Why a part does not have one program for each platform, or one archive, or undefined. */
function platformsProblem(
  name: PartName,
  files: readonly ReleasedFile[],
): string | undefined {
  const platforms = files.flatMap(({ platform }) => platform ?? []);
  if (name !== "jig")
    return files.length === 1 && platforms.length === 0
      ? undefined
      : `the release manifest does not name one archive of the ${name}`;
  if (platforms.length < files.length)
    return "the release manifest names a jig program without its platform";
  return hasRepeats(platforms)
    ? "the release manifest names a platform twice"
    : undefined;
}

/** Why the files of the list's parts do not make a release, or undefined. */
function filesProblem(manifest: ReleaseManifest): string | undefined {
  const named = namedParts(manifest);
  for (const { name, part } of named) {
    const problem = platformsProblem(name, part.files);
    if (problem !== undefined) return problem;
    if (part.firstReleased > manifest.date)
      return `the release manifest is older than its ${name}`;
  }
  return hasRepeats(
    named.flatMap(({ part }) => part.files.map((file) => file.name)),
  )
    ? "the release manifest names a file twice"
    : undefined;
}

/** Why the list's word on the hub is incomplete, or undefined: all of it is there, or none. */
function hubProblem(manifest: ReleaseManifest): string | undefined {
  const { parts, products, hub, sequence } = manifest;
  const said = [
    products.hub,
    hub,
    ...HUB_PARTS.map((name) => parts[name]),
  ].filter((each) => each !== undefined).length;
  if (said === 0) return undefined;
  if (said < HUB_PARTS.length + 2)
    return "the release manifest names a hub without all its parts, its version, its database form and the oldest hub release that reads it";
  return hub !== undefined && hub.oldestRelease > sequence
    ? "the release manifest names an oldest hub release that is newer than itself"
    : undefined;
}

/** Why a correctly signed list contradicts itself, or undefined. */
function contentProblem(manifest: ReleaseManifest): string | undefined {
  const { operations, parts, products, sequence } = manifest;
  const { tools, requires } = parts.plugin;
  if (hasRepeats(operations) || hasRepeats(tools) || hasRepeats(requires))
    return "the release manifest names an operation or a tool twice";
  const missing = missingOperation(manifest, requires);
  if (missing !== undefined)
    return `the plugin needs ${missing}, an operation the release does not have`;
  if (
    Object.values(products).some(
      (product) => (product?.actionRelease ?? 0) > sequence,
    )
  )
    return "the release manifest names an action of a release that is newer than itself";
  return filesProblem(manifest) ?? hubProblem(manifest);
}

const missingOperation = (
  { operations }: ReleaseManifest,
  needed: readonly string[],
): string | undefined => {
  const offered = new Set(operations);
  return needed.find((name) => !offered.has(name));
};

/** No list nests deeper. */
const DEEPEST = 32;

/** Whether `value` holds only what has one spelling: every number is whole and exact, unknown fields included. */
export function isPlain(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (typeof value !== "object" || value === null) return true;
  return (
    depth < DEEPEST &&
    Object.values(value).every((each) => isPlain(each, depth + 1))
  );
}

/** The form a list says it has, when it is another than this reader's. */
function otherForm(value: unknown): string | undefined {
  const given = fields(value, "-");
  const schema = given.ok ? given.value.schema : undefined;
  const number =
    typeof schema === "string" && schema.startsWith(FAMILY)
      ? /^[1-9]\d{0,8}$/.exec(schema.slice(FAMILY.length))?.[0]
      : undefined;
  return number === undefined || Number(number) === FORMAT ? undefined : number;
}

/**
 * Said of an installation whose list is in format 1, which no published
 * release had. Its key was made on its own machine, so no release follows it.
 */
export const installAnew = (recordPath: string): string =>
  `this installation was made before Jig's first published release, so it cannot be upgraded: remove ${recordPath} and install jig anew. The machine stays enrolled with its hub`;

/** The text of `bytes`. A byte order mark stays in it, where it is no JSON. */
function textOf(bytes: Uint8Array): Outcome<string> {
  try {
    return ok(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch (error) {
    return incompatible(
      `the release manifest is not UTF-8 (${errorName(error)})`,
    );
  }
}

/** Whether `bytes` are a list of the format before the first release. Nothing it says is used. */
export function isBeforeReleases(bytes: Uint8Array): boolean {
  const text = textOf(bytes);
  const parsed = parseJson(text.ok ? text.value : "", fields, "-");
  return parsed.ok && otherForm(parsed.value) === "1";
}

const anyJson: Reader<unknown> = that((_value): _value is unknown => true);

/** The file's parts, when it is exactly the text this format gives its content. */
function envelopeOf(text: string): Outcome<Read<typeof MANIFEST_FILE>> {
  const invalid = (at: string) =>
    incompatible(`the release manifest is not valid at ${at}`);
  const json = parseJson(text, anyJson, "manifest");
  if (!json.ok) return invalid(json.at);
  const other = otherForm(json.value);
  if (other === "1")
    return incompatible(
      "the release manifest has format 1, from before Jig's first published release, and nothing reads it any more",
    );
  if (other !== undefined)
    return incompatible(
      `the release manifest has format ${other}, and this jig reads format ${FORMAT}: install a jig that reads it`,
    );
  const file = MANIFEST_FILE(json.value, "manifest");
  if (!file.ok) return invalid(file.at);
  if (!isPlain(file.value))
    return incompatible(
      "the release manifest holds a number that is not whole, or nests too deep",
    );
  return `${canonicalJson(file.value)}\n` === text
    ? ok(file.value)
    : incompatible(
        "the release manifest is not written in its one form, so it was changed after signing",
      );
}

/**
 * Which release a list says it is and which key it says signed it, to find the
 * key to hold it to. Nothing of it is believed before `readManifest` read it.
 */
export function claimOf(
  bytes: Uint8Array,
): Outcome<{ sequence: number; keyId: string }> {
  const text = textOf(bytes);
  if (!text.ok) return text;
  const file = envelopeOf(text.value);
  if (!file.ok) return file;
  const named = open({ sequence: whole(1) })(file.value.manifest, "manifest");
  return named.ok
    ? ok({
        sequence: named.value.sequence,
        keyId: file.value.signature.keyId,
      })
    : incompatible(`the release manifest is not valid at ${named.at}`);
}

/** The list in `bytes` when `trusted` signed it, whichever program it describes. */
export function readManifest(
  bytes: Uint8Array,
  trusted: TrustedKey,
): Outcome<ReleaseManifest> {
  if (bytes.length > RELEASE_TEXT_MAX)
    return incompatible(
      `the release manifest is larger than ${RELEASE_TEXT_MAX} bytes`,
    );
  const text = textOf(bytes);
  if (!text.ok) return text;
  const file = envelopeOf(text.value);
  if (!file.ok) return file;
  const { manifest: written, signature } = file.value;
  if (signature.keyId !== trusted.id)
    return incompatible("the release manifest is signed by another key");
  const value = Buffer.from(signature.value, "base64");
  // The signature covers every field as it was written, the unknown ones too.
  if (
    value.toString("base64") !== signature.value ||
    !verify(null, signedBytes(written), trusted.key, value)
  )
    return incompatible("the release manifest's signature is wrong");
  const manifest = MANIFEST(written, "manifest.manifest");
  if (!manifest.ok)
    return incompatible(`the release manifest is not valid at ${manifest.at}`);
  const problem = contentProblem(manifest.value);
  return problem === undefined ? ok(manifest.value) : incompatible(problem);
}

/** Why the set the list names cannot be the one this program belongs to, or undefined. */
export function fitProblem(manifest: ReleaseManifest): Refusal | undefined {
  if (manifest.protocolVersion !== PROTOCOL)
    return incompatible(
      `the release speaks protocol ${manifest.protocolVersion}, this harness ${PROTOCOL}`,
    );
  const known = new Set(operations());
  const foreign = manifest.operations.find((name) => !known.has(name));
  return foreign === undefined
    ? undefined
    : incompatible(
        `the release promises ${foreign}, which this harness does not implement`,
      );
}

/** The file that is the harness for `platform`. */
export function programFile(
  manifest: ReleaseManifest,
  platform: string,
): Outcome<ReleasedFile> {
  const build = manifest.parts.jig.files.find((f) => f.platform === platform);
  return build === undefined
    ? incompatible(`the release has no harness for ${platform}`)
    : ok(build);
}

/** A refusal when the installed release does not have `operation`. */
export const operationProblem = (
  manifest: ReleaseManifest,
  operation: string,
): Refusal | undefined =>
  manifest.operations.includes(operation)
    ? undefined
    : incompatible(`the installed release does not have ${operation}`);
