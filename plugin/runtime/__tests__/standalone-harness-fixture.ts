/**
 * An installed standalone harness for the launcher's tests: a small shell
 * program in the harness's place, a release manifest signed with a generated
 * key and the installation record, each of which a test can alter before it
 * is written or after. The program answers the handshake with the shell
 * lines of `reply` and records every start, its arguments and its
 * environment beside itself, so a test can say what was started. It uses
 * nothing from `PATH`.
 */
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import type { LaunchPlace } from "../standalone-harness.ts";

export const ON_WINDOWS = skipsOnWindows(
  "file-system",
  "the installed harness is a shell script, which Windows cannot start by path",
);

/** This plugin copy, as the installer would record it. */
const PLUGIN_ROOT = realpathSync(resolve(import.meta.dir, "..", ".."));
export const PLATFORM = `${process.platform}-${process.arch}`;

/** The handshake's answer, from the request the shell read into `line`. */
export const READY = `id=\${line#*'"id":"'}
id=\${id%%'"'*}
digest=\${line#*'"expectedPackageDigest":"'}
digest=\${digest%%'"'*}
reply='{"kind":"harness.handshake","v":1,"id":"reply-1","replyTo":"'$id'","payload":{"harnessDigest":"'$digest'","protocolVersion":1,"supportedWorkflows":["pickup"],"ready":true}}'
printf '%s\\n' "$reply"`;

const program = (reply: string): string => `#!/bin/sh
calls=\${0%/*}/calls
if [ "$1" = stdio ]; then
  printf 'stdio\\n' >> "$calls"
  /usr/bin/env > "$calls.stdio-env"
  IFS= read -r line
  ${reply}
  while IFS= read -r line; do :; done
  exit 0
fi
printf 'run\\n' >> "$calls"
printf '%s\\0' "$@" > "$calls.args"
/usr/bin/env > "$calls.run-env"
if [ "$2" = say ]; then
  printf 'the answer\\n'
  printf 'a diagnostic\\n' >&2
fi
if [ "$2" = signal ]; then kill -TERM $$; fi
exit 7
`;

export const sha256 = (bytes: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export interface Signer {
  privateKey: KeyObject;
  /** The base64 SPKI DER form the installation record carries. */
  publicKey: string;
}

export function signer(): Signer {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
}

/** The one key the tests' machine trusts. */
export const TRUSTED = signer();

/** JSON with sorted keys and no whitespace, written here on its own so the launcher's form is checked against a second one. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    field !== null && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : field,
  );
}

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PART = {
  version: "0.1.0",
  commit: COMMIT,
  bun: { version: "1.5.0", revision: COMMIT },
  firstReleased: "2027-01-15",
};
const archive = (name: string) => ({
  name,
  digest: sha256(name),
  size: 1024,
});
/** What this copy of the plugin needs, which the fixture's harness offers. */
const NEEDED: string[] = JSON.parse(
  readFileSync(join(PLUGIN_ROOT, "runtime", "operations.json"), "utf8"),
).requires;

/** The body of a release's list whose one harness has `digest`; a newer one lists a tool this launcher does not know. */
function manifestBody(digest: string, isNewer: boolean) {
  return {
    sequence: 3,
    date: "2027-01-15",
    protocolVersion: 1,
    operations: [...NEEDED],
    products: {
      plugin: { version: "0.1.0" },
      harness: { version: "0.1.0" },
    },
    parts: {
      plugin: {
        ...PART,
        tree: sha256("a plugin"),
        files: [archive("jig-plugin.tar")],
        tools: ["claude-code", ...(isNewer ? ["next-tool"] : [])],
        requires: ["harness.handshake"],
      },
      jig: {
        ...PART,
        files: [
          { name: `jig-${PLATFORM}`, platform: PLATFORM, digest, size: 1024 },
        ],
      },
      dispatcher: {
        ...PART,
        tree: sha256("a dispatcher"),
        files: [archive("jig-dispatcher.tar")],
      },
    },
  };
}
export type ManifestBody = ReturnType<typeof manifestBody>;

/** A signed manifest file's text; `as` claims another key than the one that signed. */
export function signedManifest(
  manifest: unknown,
  by: Signer = TRUSTED,
  as: Signer = by,
): string {
  const body = Buffer.from(`jig-release-manifest/v2\n${canonical(manifest)}`);
  return `${canonical({
    schema: "jig-release-manifest/v2",
    manifest,
    signature: {
      algorithm: "ed25519",
      keyId: sha256(Buffer.from(as.publicKey, "base64")),
      value: sign(null, body, by.privateKey).toString("base64"),
    },
  })}\n`;
}

/** An installation record for the fixture's files. */
function recordBody(binary: string, manifestPath: string, manifest: string) {
  return {
    schema: "jig-harness-installation/v2",
    sequence: 3,
    harness: {
      path: binary,
      digest: sha256(readFileSync(binary)),
      version: "0.1.0",
    },
    manifest: { path: manifestPath, digest: sha256(manifest) },
    plugin: {
      path: join(dirname(binary), "plugin"),
      digest: sha256("a plugin"),
    },
    dispatcher: {
      path: join(dirname(binary), "dispatcher"),
      digest: sha256("a dispatcher"),
    },
    trustedKey: TRUSTED.publicKey,
    tools: [
      {
        id: "claude-code",
        pluginRoot: PLUGIN_ROOT,
        program: "/usr/bin/true",
        programDigest: sha256("true"),
      },
    ],
    programs: { git: "/usr/bin/git" },
    forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
  };
}
type RecordBody = ReturnType<typeof recordBody>;

export interface InstallOptions {
  /** The release lists a tool this launcher does not know beside its own. */
  isNewer?: boolean;
  /** The folder the installation's root is made in. */
  parent?: string;
  /** The shell lines that answer the handshake. */
  reply?: string;
  /** The whole program, in place of the shell one. */
  program?: string;
  /** Alters the manifest before it is signed. */
  manifest?: (body: ManifestBody) => unknown;
  /** The manifest file's text, in place of a signed one. */
  signed?: (body: ManifestBody) => string;
  /** Alters the record before it is written. */
  record?: (body: RecordBody) => unknown;
}

const installed: Installation[] = [];

/** A fresh installation, removed by `removeInstallations`. */
export function install(options?: InstallOptions): Installation {
  const installation = new Installation(options);
  installed.push(installation);
  return installation;
}

/** Removes every installation made since the last call: a test's clean-up. */
export function removeInstallations(): void {
  for (const { root } of installed.splice(0))
    rmSync(root, { recursive: true, force: true });
}

/** A fresh machine home with a harness installed in it. */
export class Installation {
  readonly root: string;
  readonly directory: string;
  readonly binary: string;
  readonly manifestPath: string;
  readonly recordPath: string;
  readonly place: LaunchPlace;

  constructor(options: InstallOptions = {}) {
    this.root = realpathSync(
      mkdtempSync(join(options.parent ?? tmpdir(), "jig-standalone-harness-")),
    );
    const state = join(this.root, "home", ".jig", "harness");
    this.directory = join(state, "release");
    this.binary = join(this.directory, "jig");
    this.manifestPath = join(this.directory, "manifest.json");
    this.recordPath = join(state, "installation.json");
    const cwd = join(this.root, "work");
    // The person's home and the installer's directories are private to them,
    // as `jig install` leaves them.
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      this.binary,
      options.program ?? program(options.reply ?? READY),
      { mode: 0o700 },
    );
    const body = manifestBody(
      sha256(readFileSync(this.binary)),
      options.isNewer === true,
    );
    const manifest =
      options.signed?.(body) ??
      signedManifest(options.manifest?.(body) ?? body);
    writeFileSync(this.manifestPath, manifest, { mode: 0o600 });
    const record = recordBody(this.binary, this.manifestPath, manifest);
    writeFileSync(
      this.recordPath,
      JSON.stringify(options.record?.(record) ?? record),
      { mode: 0o600 },
    );
    this.place = {
      cwd,
      env: { PATH: "", JIG_HOME: join(this.root, "home", ".jig") },
      // Long enough for a loaded machine; a test of the limit sets its own.
      handshakeMs: 30_000,
    };
  }

  /** Every start of the harness, in order: `stdio` for the handshake, `run` for anything else. */
  get starts(): string[] {
    const calls = join(this.directory, "calls");
    return existsSync(calls)
      ? readFileSync(calls, "utf8").trimEnd().split("\n")
      : [];
  }

  /** The arguments the last `run` got. */
  get args(): string[] {
    return readFileSync(join(this.directory, "calls.args"), "utf8")
      .split("\0")
      .slice(0, -1);
  }

  /** The names of the variables one start had. */
  variables(start: "stdio" | "run"): string[] {
    return readFileSync(join(this.directory, `calls.${start}-env`), "utf8")
      .split("\n")
      .map((line) => line.split("=", 1)[0] ?? "")
      .filter((name) => name !== "");
  }
}
