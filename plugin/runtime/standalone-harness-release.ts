/**
 * Which standalone harness may run: what the installation record and the
 * signed release list (`standalone-harness-list.ts`) must say before the
 * launcher starts anything. The record is described in
 * [RECORDS.md](../RECORDS.md#the-standalone-harness-installation).
 *
 * The installer checks a release's signature before it writes the record, so
 * the record is what this machine trusts. The launcher checks the files
 * against it, and the manifest's signature against the key it names, again
 * before every start. Nothing here uses the network.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../shared/agent-harness/port.ts";
import { jigHome } from "../shared/jig-home.ts";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import { type Infer, matches, s, type Shape } from "../shared/shapes.ts";
import { trustedDigest, trustedText } from "./standalone-harness-files.ts";
import {
  DIGEST,
  isBeforeReleases,
  OPERATION,
  readKey,
  readList,
  type ReleaseList,
} from "./standalone-harness-list.ts";

export { DIGEST, OPERATION } from "./standalone-harness-list.ts";

/** The version of the messages this launcher and the harness exchange. */
export const PROTOCOL_VERSION = 1;
/** What the launcher itself asks of any harness. */
const HANDSHAKE = "harness.handshake";
const RECORD_SCHEMA = "jig-harness-installation/v1";

const CLOSED = { additionalProperties: false } as const;
/** No list in either file comes near this length. */
const MOST = { maxItems: 64 } as const;
const digest = s.string({ pattern: DIGEST.source });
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

/** The version both plugin manifests carry on `main`; every build writes its own in. */
export const SOURCE_VERSION = "0.0.0-dev";
const REPOSITORY = "https://github.com/jig-harness/jig.git";

/**
 * Said at the first skill of a plugin that was installed from `main`, where
 * nothing else tells the person that it is not a published one, or `null`:
 * a harness is installed here, or this copy is a build.
 */
export function developmentAdvice(
  env: NodeJS.ProcessEnv,
  pluginRoot = join(import.meta.dir, ".."),
): string | null {
  const record = attempt("missing", "the installation record", () =>
    lstatSync(recordPath(env), { throwIfNoEntry: false }),
  );
  // One that cannot be looked for is the next reading's to name.
  if (!record.ok || record.value !== undefined) return null;
  const manifest = attempt("missing", "the plugin's manifest", (): unknown =>
    JSON.parse(
      readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"),
    ),
  );
  const version = manifest.ok
    ? (manifest.value as { version?: unknown } | null)?.version
    : undefined;
  return version === SOURCE_VERSION
    ? `this is Jig's development plugin, from the branch main, and its skills need the standalone harness, which is not installed here. Change to the published plugin on the channel stable. Claude Code: claude plugin marketplace remove jig --scope user && claude plugin install jig --marketplace ${REPOSITORY}#stable. Codex: codex plugin marketplace remove jig && codex plugin marketplace add ${REPOSITORY} --ref stable && codex plugin add jig@jig`
    : null;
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

const PLATFORM = `${process.platform}-${process.arch}`;

/** The release's harness for this machine. */
const programOf = ({ parts }: ReleaseList) =>
  parts.jig.files.find((file) => file.platform === PLATFORM);

/** Why the manifest has no tested build for this machine with that digest, or `null`. */
function buildProblem(manifest: ReleaseList, digest: string): string | null {
  if (manifest.protocolVersion !== PROTOCOL_VERSION)
    return `the installed harness speaks protocol version ${manifest.protocolVersion}, and this plugin speaks ${PROTOCOL_VERSION}`;
  const build = programOf(manifest);
  if (build === undefined)
    return `the release manifest names no harness build for ${PLATFORM}`;
  return build.digest === digest
    ? null
    : `the release manifest names another harness build for ${PLATFORM} than the one expected`;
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

const NEEDS = s.object(
  { requires: s.array(s.string({ pattern: OPERATION.source })) },
  CLOSED,
);

/**
 * What this copy of the plugin needs, in its own words: an agent tool may have
 * updated the plugin past the release that is installed. The private copy of
 * this launcher that the `jig` command runs is no plugin and says nothing.
 */
function ownNeeds(): Checked<readonly string[]> {
  const path = join(import.meta.dir, "operations.json");
  const read = attempt("invalid", path, (): unknown =>
    JSON.parse(readFileSync(path, "utf8")),
  );
  if (!read.ok)
    return (read.failure.cause as NodeJS.ErrnoException | undefined)?.code ===
      "ENOENT"
      ? ok([])
      : refused(`${path} cannot be read`, read.failure.cause);
  return matches(NEEDS, read.value)
    ? ok((read.value as Infer<typeof NEEDS>).requires)
    : refused(`${path} is not in the form this launcher reads`);
}

/**
 * Why the harness does not offer every operation this start needs, or `null`:
 * the handshake, what the caller names and what this copy of the plugin needs.
 */
function operationsProblem(
  { operations, parts }: ReleaseList,
  own: readonly string[],
  required: readonly string[],
): string | null {
  const unpinned = own.filter((id) => !parts.plugin.tools.includes(id));
  if (unpinned.length > 0)
    return `the release manifest pins no plugin for ${unpinned.join(" and ")}`;
  const needs = ownNeeds();
  if (!needs.ok) return needs.failure.reason;
  const offered = new Set(operations);
  const missing = [...new Set([HANDSHAKE, ...required, ...needs.value])].filter(
    (operation) => !offered.has(operation),
  );
  return missing.length === 0
    ? null
    : `the installed harness does not offer ${missing.join(", ")}`;
}

/** The release list at `path`, when the key `keyText` signed it, with the digest of its bytes. */
function readRelease(
  path: string,
  cwd: string,
  keyText: string,
  problemOf: (file: { text: string; digest: string }) => string | null = () =>
    null,
): Checked<{ list: ReleaseList; digest: string }> {
  const file = trustedText("the release manifest", path, cwd);
  if (!file.ok) return refused(file.failure.reason, file.failure.cause);
  const problem = problemOf(file.value);
  if (problem !== null) return refused(problem);
  const key = readKey(keyText);
  if (!key.ok) return key;
  const list = readList(
    `the release manifest ${path}`,
    file.value.text,
    key.value,
  );
  return list.ok ? ok({ list: list.value, digest: file.value.digest }) : list;
}

/** Said of an installation from before the first release, whose key no release was signed with. */
const installAnew = (record: string): string =>
  `this installation was made before Jig's first published release, so it cannot be upgraded: remove ${record} and install jig anew. The machine stays enrolled with its hub`;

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
  const read = readRelease(manifestPath, cwd, trustedKey, (file) =>
    file.digest !== record.manifest.digest
      ? `the release manifest ${manifestPath} has the digest ${file.digest}, and the installation record names ${record.manifest.digest}`
      : isBeforeReleases(file.text)
        ? installAnew(recordPath(env))
        : null,
  );
  if (!read.ok) return read;
  const { list, digest: manifestDigest } = read.value;
  if (
    list.sequence !== record.sequence ||
    list.parts.jig.version !== record.harness.version
  )
    return refused(
      "the installation record and the release manifest name different releases",
    );
  const pluginRoot = realpathSync(join(import.meta.dir, ".."));
  const own = ownTools(record, pluginRoot);
  const problem =
    buildProblem(list, digest) ??
    toolProblem(record) ??
    operationsProblem(list, own, required);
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
  const read = readRelease(
    join(folder, "manifest.json"),
    cwd,
    keyText.value.text,
  );
  if (!read.ok) return read;
  const { list, digest: manifestDigest } = read.value;
  const program = programOf(list);
  if (program === undefined)
    return refused(
      `the release manifest names no harness build for ${PLATFORM}`,
    );
  const path = join(folder, program.name);
  const binary = trustedDigest("the release's program", path, cwd);
  if (!binary.ok) return refused(binary.failure.reason, binary.failure.cause);
  const problem =
    buildProblem(list, binary.value) ?? operationsProblem(list, [], required);
  return problem === null
    ? ok({ path, digest: binary.value, manifestDigest })
    : refused(problem);
}
