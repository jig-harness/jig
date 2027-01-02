/**
 * The signed release list, as the launcher believes it: its one written form,
 * the signature of the key this machine trusts, and contents that do not
 * contradict each other. The format is described in
 * [RECORDS.md](../RECORDS.md#the-release-list). The harness has a reader of its
 * own, and a test gives both the same lists, so a mistake in one of them is
 * not a mistake in both.
 */
import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import { type Infer, matches, s, type Shape } from "../shared/shapes.ts";

export const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** A name of the hub's protocol, or `skill.<skill>.<script>`. */
export const OPERATION =
  /^[a-z][a-z0-9_-]{0,63}(?:\.[a-z0-9][a-z0-9_-]{0,63}){1,3}$/;

const FAMILY = "jig-release-manifest/v";
const FORMAT = 2;
const SCHEMA = `${FAMILY}${FORMAT}`;

const CLOSED = { additionalProperties: false } as const;
const operation = s.string({ pattern: OPERATION.source });
const digest = s.string({ pattern: DIGEST.source });
const number = s.integer({ minimum: 1 });
const commit = s.string({ pattern: /^[0-9a-f]{40}$/.source });
const version = s.string({
  pattern:
    /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
      .source,
  maxLength: 64,
});
const day = s.string({ pattern: /^\d{4}-\d{2}-\d{2}$/.source });
const operations = s.array(operation, {
  minItems: 1,
  maxItems: 1024,
  uniqueItems: true,
});

const FILE = s.object({
  name: s.string({
    pattern: /^(?!manifest\.json$)[a-z0-9][a-z0-9._-]{0,127}$/.source,
  }),
  digest,
  size: number,
  platform: s.optional(
    s.string({ pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.source }),
  ),
  url: s.optional(s.string({ pattern: /^https:\/\/[!-~]{1,2040}$/.source })),
});
const PART = {
  version,
  commit,
  bun: s.object({ version, revision: commit }),
  firstReleased: day,
  files: s.array(FILE, { minItems: 1, maxItems: 64 }),
};
const FOLDER = { ...PART, tree: digest };
const PRODUCT = s.object({ version, actionRelease: s.optional(number) });
const HUB_PARTS = ["hub", "dashboard", "front", "integration"] as const;

/** What is not named here is passed over: a later release may say more. The signature covers it. */
const LIST = s.object({
  sequence: number,
  date: day,
  protocolVersion: number,
  operations,
  products: s.object({
    plugin: PRODUCT,
    harness: PRODUCT,
    hub: s.optional(PRODUCT),
  }),
  parts: s.object({
    plugin: s.object({
      ...FOLDER,
      // A later release may name a tool this launcher does not know.
      tools: s.array(
        s.string({ pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.source }),
        { minItems: 1, maxItems: 64, uniqueItems: true },
      ),
      requires: operations,
    }),
    jig: s.object(PART),
    dispatcher: s.object(FOLDER),
    hub: s.optional(s.object(FOLDER)),
    dashboard: s.optional(s.object(FOLDER)),
    front: s.optional(s.object(FOLDER)),
    integration: s.optional(s.object(FOLDER)),
  }),
  hub: s.optional(s.object({ databaseForm: number, oldestRelease: number })),
});
export type ReleaseList = Infer<typeof LIST>;

/** The file around the list is closed: no signature covers what stands here. */
const ENVELOPE = s.object(
  {
    schema: s.literal(SCHEMA),
    manifest: s.object({}),
    signature: s.object(
      {
        algorithm: s.literal("ed25519"),
        keyId: digest,
        value: s.string({ pattern: /^[A-Za-z0-9+/]{86}==$/.source }),
      },
      CLOSED,
    ),
  },
  CLOSED,
);

type Checked<T> = Outcome<T, "version-incompatible">;
const refused = (reason: string, cause?: unknown): Checked<never> =>
  failed("version-incompatible", reason, cause);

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
export interface TrustedKey {
  key: KeyObject;
  keyId: string;
}

/** The Ed25519 public key in its one written form: canonical base64 of its SPKI DER, on one line. */
export function readKey(text: string): Checked<TrustedKey> {
  const der = fromBase64(text.endsWith("\n") ? text.slice(0, -1) : text);
  if (der === null) return refused("the trusted key is not base64");
  const read = attempt("invalid", "the trusted key", () =>
    createPublicKey({ key: der, format: "der", type: "spki" }),
  );
  if (!read.ok)
    return refused(
      "the trusted key cannot be read as a public key",
      read.failure.cause,
    );
  return read.value.asymmetricKeyType === "ed25519" &&
    read.value.export({ format: "der", type: "spki" }).equals(der)
    ? ok({
        key: read.value,
        keyId: `sha256:${createHash("sha256").update(der).digest("hex")}`,
      })
    : refused("the trusted key is not an Ed25519 key");
}

/** Whether `value` has one spelling only: whole, exact numbers, and no deep nesting. */
function isPlain(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (typeof value !== "object" || value === null) return true;
  return (
    depth < 32 && Object.values(value).every((each) => isPlain(each, depth + 1))
  );
}

/** The number of the format a list says it has, when it says one. */
function formatOf(value: unknown): string | undefined {
  const schema = (value as { schema?: unknown } | null)?.schema;
  return typeof schema === "string" && schema.startsWith(FAMILY)
    ? /^[1-9]\d{0,8}$/.exec(schema.slice(FAMILY.length))?.[0]
    : undefined;
}

/** Whether the text is a list from before the first release; nothing else it says is used. */
export function isBeforeReleases(text: string): boolean {
  const parsed = attempt("invalid", "a list", (): unknown => JSON.parse(text));
  return parsed.ok && formatOf(parsed.value) === "1";
}

const hasRepeats = (names: readonly unknown[]): boolean =>
  new Set(names).size !== names.length;

const isDay = (text: string): boolean =>
  attempt("invalid", "a day", () => Temporal.PlainDate.from(text)).ok;

/** Whether a file may be fetched from `url`: it is written as a browser would write it, with no name and no fragment. */
function isAddress(url: string): boolean {
  const at = URL.parse(url);
  return (
    at?.href === url &&
    at.username === "" &&
    at.password === "" &&
    !url.includes("#")
  );
}

type Part = ReleaseList["parts"]["jig"];

/** Whether a part has one file for each platform, or one for all when it is no program. */
function isWhole(name: string, { files }: Part): boolean {
  const platforms = files.map((file) => file.platform);
  return name === "jig"
    ? !platforms.includes(undefined) && !hasRepeats(platforms)
    : platforms.length === 1 && platforms[0] === undefined;
}

/** Why the files of one part belong to no release of this day, or `null`. */
function partProblem(name: string, part: Part, date: string): string | null {
  if (!isWhole(name, part))
    return `it does not name the files of the ${name} once each`;
  if (!isDay(part.firstReleased) || part.firstReleased > date)
    return `it is older than its ${name}`;
  return part.files.some(({ url }) => url !== undefined && !isAddress(url))
    ? `it names an address of the ${name} that no file is fetched from`
    : null;
}

const KNOWN_PARTS: readonly string[] = [
  "plugin",
  "jig",
  "dispatcher",
  ...HUB_PARTS,
];

/** Why the files of the list's parts make no release, or `null`. */
function filesProblem({ parts, date }: ReleaseList): string | null {
  const known = Object.entries(parts).filter(([name]) =>
    KNOWN_PARTS.includes(name),
  );
  for (const [name, part] of known) {
    const problem = partProblem(name, part, date);
    if (problem !== null) return problem;
  }
  return hasRepeats(
    known.flatMap(([, part]) => part.files.map((file) => file.name)),
  )
    ? "it names a file twice"
    : null;
}

/** Why what the list says of a hub is incomplete, or `null`: all of it, or nothing. */
function hubProblem(list: ReleaseList): string | null {
  const said = [
    list.hub,
    list.products.hub,
    ...HUB_PARTS.map((name) => list.parts[name]),
  ];
  if (said.every((each) => each === undefined)) return null;
  if (said.includes(undefined))
    return "it names a hub without all its parts, its version, its database form and the oldest hub release that reads it";
  return (list.hub?.oldestRelease ?? 0) > list.sequence
    ? "it names an oldest hub release that is newer than itself"
    : null;
}

/** Why a correctly signed list contradicts itself, or `null`. */
function contentProblem(list: ReleaseList): string | null {
  const offered = new Set(list.operations);
  const missing = list.parts.plugin.requires.find((name) => !offered.has(name));
  if (missing !== undefined)
    return `its plugin needs ${missing}, which its harness does not offer`;
  if (!isDay(list.date)) return "its date is no day";
  const { plugin, harness, hub } = list.products;
  if (
    [plugin, harness, hub].some(
      (product) => (product?.actionRelease ?? 0) > list.sequence,
    )
  )
    return "it names an action of a release that is newer than itself";
  return filesProblem(list) ?? hubProblem(list);
}

/** `value` when it has the form of `shape`. */
const held = <S extends Shape>(shape: S, value: unknown): Infer<S> | null =>
  matches(shape, value) ? (value as Infer<S>) : null;

/** The list in `text` when `trusted` signed it; `what` names the file in a refusal. */
export function readList(
  what: string,
  text: string,
  { key, keyId }: TrustedKey,
): Checked<ReleaseList> {
  const parsed = attempt("invalid", what, (): unknown => JSON.parse(text));
  if (!parsed.ok) return refused(`${what} is not JSON`, parsed.failure.cause);
  const format = formatOf(parsed.value);
  if (format !== undefined && format !== String(FORMAT))
    return refused(
      `${what} has format ${format}, and this launcher reads format ${FORMAT}`,
    );
  const file = held(ENVELOPE, parsed.value);
  if (file === null || !isPlain(file))
    return refused(`${what} is not in the form this launcher reads`);
  if (`${canonicalJson(file)}\n` !== text)
    return refused(
      `${what} is not written in its one form, so it was changed after signing`,
    );
  if (file.signature.keyId !== keyId)
    return refused(`${what} is signed with a key this machine does not trust`);
  const signature = fromBase64(file.signature.value);
  const body = `${SCHEMA}\n${canonicalJson(file.manifest)}`;
  if (
    signature === null ||
    !verify(null, Buffer.from(body, "utf8"), key, signature)
  )
    return refused(
      `${what} has a signature that does not verify with the trusted key`,
    );
  const list = held(LIST, file.manifest);
  if (list === null)
    return refused(`${what} is not in the form this launcher reads`);
  const problem = contentProblem(list);
  return problem === null ? ok(list) : refused(`${what}: ${problem}`);
}
