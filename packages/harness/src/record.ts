// Scope: the installation record: which harness, manifest, key, plugins and
// programs the last verified install left on this machine. It sits in the
// person's own state, never in a checkout, and everything the harness starts
// is named in it by absolute path, so nothing is ever looked up on PATH.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DIGEST } from "./digest.ts";
import { incompatible, ok, type Outcome } from "./refusal.ts";
import {
  closed,
  listOf,
  fields,
  literal,
  oneOf,
  open,
  parseJson,
  text,
  that,
  whole,
  type Read,
} from "./shape.ts";
import { TOOL_IDS } from "./tools.ts";

const FAMILY = "jig-harness-installation/v";
export const RECORD_SCHEMA = `${FAMILY}2` as const;

const path = that(
  (value): value is string =>
    typeof value === "string" &&
    value.length <= 4096 &&
    !/\p{Cc}/u.test(value) &&
    isAbsolute(value),
);
const digest = text(DIGEST);

/** A loopback address, written as an address: a name could resolve elsewhere. */
const LOOPBACK = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

/** Whether `value` is where a forge's API may be reached: over TLS, or on this machine. */
function isApiBase(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  const plain = url.username + url.password + url.search + url.hash === "";
  return (
    plain &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && LOOPBACK.test(url.hostname)))
  );
}

/** A tool as `jig install` is asked for it. */
export const requestedTool = closed({
  id: oneOf(TOOL_IDS),
  pluginRoot: path,
  program: path,
});
/** A tool as the record pins it: its program's bytes too, as they were at the install. */
const toolEntry = open(
  {
    id: oneOf(TOOL_IDS),
    pluginRoot: path,
    program: path,
    programDigest: digest,
  },
  { clientVersion: text(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/) },
);
export const forgeEntry = closed({
  host: text(/^[a-z0-9.-]{1,253}(?::\d{1,5})?$/),
  apiBase: that(isApiBase),
});
/** A directory name an installation accepts as installed dependencies: plain, and never `.`, `..` or `.git`. */
export const dependencyDirName = that(
  (value): value is string =>
    typeof value === "string" &&
    /^[A-Za-z0-9._-]{1,64}$/.test(value) &&
    ![".", "..", ".git"].includes(value.toLowerCase()),
);
export const programEntries = closed({ git: path }, { gh: path });

/** One release on this machine. Everything of it sits in one folder, and nothing but `jig` writes there. */
const SET = {
  sequence: whole(1),
  harness: open({ path, digest, version: text(/^.{1,64}$/) }),
  manifest: open({ path, digest }),
  /** The plugin for work from a hub, and the digest of its tree. The agent tools have copies of their own. */
  plugin: open({ path, digest }),
  dispatcher: open({ path, digest }),
};
const key = text(/^[A-Za-z0-9+/=]{1,512}$/);
/** The set before, with the key that signed its list when that is another one. */
const KEPT_SET = open(SET, { trustedKey: key });

/**
 * The whole record. The plugin's launcher reads the same one, and a test holds
 * its fields to these. Another release than this one may have written it, so a
 * field that is not known here is passed over.
 */
export const RECORD = open(
  {
    schema: literal(RECORD_SCHEMA),
    ...SET,
    /** The key that signed the list in force. Which keys count is in `trust.json`. */
    trustedKey: key,
    tools: listOf(toolEntry),
    programs: programEntries,
    forges: listOf(forgeEntry),
  },
  {
    dependencyDirs: listOf(dependencyDirName),
    /** The set before this one, which `jig rollback` returns to. */
    kept: KEPT_SET,
    /** The release a way back left. Nothing installs it again by itself. */
    left: whole(1),
    /** How many key changes were followed when this release was put in force. Absent: this machine follows no channel. */
    keyChanges: whole(0),
  },
);

/** Whether `body` is a record from before the first published release. */
export const isEarlierRecord = (body: string): boolean => {
  const read = parseJson(body, fields, "installation");
  return read.ok && read.value.schema === `${FAMILY}1`;
};

export type InstalledSet = Read<typeof KEPT_SET>;
export type InstallationRecord = Read<typeof RECORD>;
export type RequestedTool = Read<typeof requestedTool>;
export type InstalledTool = Read<typeof toolEntry>;
export type Forge = Read<typeof forgeEntry>;

/** Jig's own directory: `JIG_HOME` when it is set to something, or `~/.jig`. */
export const jigHome = (named: string | undefined): string =>
  named === undefined || named.trim() === ""
    ? join(homedir(), ".jig")
    : resolve(named);

/** Where the harness's versions and record sit. */
export const harnessDir = (home: string): string => join(home, "harness");
export const recordPath = (home: string): string =>
  join(harnessDir(home), "installation.json");

const isUnique = (names: readonly string[]): boolean =>
  new Set(names).size === names.length;

export function parseRecord(body: string): Outcome<InstallationRecord> {
  const parsed = parseJson(body, RECORD, "installation");
  if (!parsed.ok)
    return incompatible(`the installation record is not valid at ${parsed.at}`);
  const { tools, forges, dependencyDirs } = parsed.value;
  return isUnique(tools.map((t) => t.id)) &&
    isUnique(forges.map((f) => f.host)) &&
    isUnique(dependencyDirs ?? [])
    ? ok(parsed.value)
    : incompatible(
        "the installation record names a tool, forge or dependency directory twice",
      );
}

export const recordText = (record: InstallationRecord): string =>
  `${JSON.stringify(record, null, 2)}\n`;
