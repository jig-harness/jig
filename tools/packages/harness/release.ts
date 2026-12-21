// Scope: making a release of the standalone harness: the package's
// bundle compiled into one executable for this platform, and the manifest
// that says which agent plugins were tested with it, signed with the key file
// it is given. It writes a new or empty directory that `jig install` reads,
// never replaces or removes a file there, and publishes nothing.
//
//   bun tools/packages/harness/release.ts --key <private key file> \
//     --sequence <n> --out <directory> [--tool <id>=<plugin root>]...
import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { isRecord } from "../../../lib/record.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  MANIFEST_SCHEMA,
  OPERATIONS,
  PROTOCOL,
  type ReleaseManifest,
  signedBytes,
} from "../../../packages/harness/src/manifest.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import { TOOL_IDS } from "../../../packages/harness/src/tools.ts";
import { buildPackage } from "../build-package.ts";
import {
  harnessBundleKey,
  harnessSourceKey,
  reuseOrCompile,
} from "./compile-cache.ts";

const PACKAGE = "packages/harness";
const USAGE =
  "usage: bun tools/packages/harness/release.ts --key <private key file> --sequence <n> --out <directory> [--tool <id>=<plugin root>]...";

/** The operations the plugin's launcher asks the harness for. */
const PLUGIN_REQUIRES = ["harness.handshake"];

/** A release that cannot be made from what was given. */
export class ReleaseError extends Error {
  override name = "ReleaseError";
}

/** How this platform's harness is named in a release directory. */
export const buildName = (): string => `jig-${hostPlatform()}`;
export const hostPlatform = (): string => `${process.platform}-${process.arch}`;

/**
 * Compiles `<dist>/main.js` into one executable at `out`. The executable
 * reads no `.env` and no `bunfig.toml` from the directory it is started in,
 * so a checkout cannot change what it runs.
 */
export function compileHarness(dist: string, out: string): void {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      // Avoid parsing the whole skill bundle during the bounded handshake.
      "--bytecode",
      "--format=esm",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      join(dist, "main.js"),
      "--outfile",
      out,
    ],
    { cwd: dist, stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0)
    throw new ReleaseError(
      `the harness did not compile: ${run.stderr.toString().trim()}`,
    );
}

/** Writes the protocol's generated code, which the bundle holds and a fresh checkout lacks. */
function generateProtocol(root: string): void {
  const run = Bun.spawnSync(
    [process.execPath, "--no-env-file", "scripts/generate.ts"],
    { cwd: join(root, "packages/protocol"), stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0)
    throw new ReleaseError(
      `the protocol was not generated: ${run.stderr.toString().trim()}`,
    );
}

/** The public key's two written forms: its base64 DER text and its identity. */
function signerOf(key: KeyObject): { text: string; id: string } {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return { text: der.toString("base64"), id: digestOf(der) };
}

/** The release manifest file's text, signed by `key`. */
export const signedManifest = (
  manifest: ReleaseManifest,
  key: KeyObject,
): string =>
  `${JSON.stringify(
    {
      schema: MANIFEST_SCHEMA,
      manifest,
      signature: {
        algorithm: "ed25519",
        keyId: signerOf(key).id,
        value: sign(null, signedBytes(manifest), key).toString("base64"),
      },
    },
    null,
    2,
  )}\n`;

/** A field of a JSON file that must be text. */
function textField(file: string, name: string): string {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  const value = isRecord(parsed) ? parsed[name] : undefined;
  if (typeof value !== "string")
    throw new ReleaseError(`${file} has no ${name}`);
  return value;
}

type LockedTool = ReleaseManifest["tools"][number];

/** The directory of Jig's own tests, which no built plugin holds. */
const TESTS = "__tests__";

/** A plugin tree as the signed lockfile names it. */
export function lockedTool(id: LockedTool["id"], root: string): LockedTool {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  if (files.some((path) => path.split(sep).includes(TESTS)))
    throw new ReleaseError(
      `${root} holds ${TESTS}, so it is a source tree; pass the plugin/ folder of the built plugin artifact (bun tools/plugin/artifact.ts <directory>)`,
    );
  const digest = pluginTreeDigest(root);
  if (!digest.ok) throw new ReleaseError(digest.reason);
  return {
    id,
    pluginVersion: textField(
      join(root, ".claude-plugin", "plugin.json"),
      "version",
    ),
    pluginDigest: digest.value,
    requires: PLUGIN_REQUIRES,
  };
}

export interface ReleaseRequest {
  /** The repository the harness is built from. */
  readonly root: string;
  readonly out: string;
  readonly key: KeyObject;
  readonly sequence: number;
  readonly tools: readonly LockedTool[];
  /** Changes the bundled program before it is compiled: how a test makes a successor whose program differs. */
  readonly edit?: (bundle: string) => string;
  /** Opt-in test cache directory for compiled harness binaries. Never set by release CLIs. */
  readonly cacheDir?: string;
}

/** Refuses an output folder that holds anything, so a release never replaces or removes a file. */
function freshFolder(out: string): void {
  if (existsSync(out) && readdirSync(out).length > 0)
    throw new ReleaseError(
      `${out} is not empty; a release is written into a new or empty folder`,
    );
  mkdirSync(dirname(out), { recursive: true });
}

/** Compiles the harness into `program`, bundling it in a folder of its own that is removed after; `edit` changes the bundle first. */
async function compileInto(
  root: string,
  program: string,
  edit?: (bundle: string) => string,
  cacheDir?: string,
): Promise<void> {
  const dist = mkdtempSync(join(tmpdir(), "jig-harness-bundle-"));
  try {
    await buildPackage(root, PACKAGE, dist);
    const main = join(dist, "main.js");
    if (edit !== undefined)
      writeFileSync(main, edit(readFileSync(main, "utf8")));
    if (cacheDir !== undefined) {
      await reuseOrCompile(
        cacheDir,
        harnessBundleKey(readFileSync(main)),
        program,
        (target) => compileHarness(dist, target),
      );
    } else {
      compileHarness(dist, program);
    }
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
}

/** Builds, compiles and signs a release into the new or empty folder `out`; returns its manifest. */
export async function makeRelease(
  request: ReleaseRequest,
): Promise<ReleaseManifest> {
  const { root, out, key, sequence, tools, cacheDir } = request;
  freshFolder(out);
  const staged = mkdtempSync(join(dirname(out), ".jig-release-"));
  try {
    const program = join(staged, buildName());
    if (cacheDir !== undefined && request.edit === undefined) {
      await reuseOrCompile(
        cacheDir,
        harnessSourceKey(root),
        program,
        async (target) => {
          generateProtocol(root);
          await compileInto(root, target);
        },
      );
    } else {
      generateProtocol(root);
      await compileInto(root, program, request.edit, cacheDir);
    }
    const manifest: ReleaseManifest = {
      sequence,
      protocolVersion: PROTOCOL,
      harness: {
        version: textField(join(root, PACKAGE, "package.json"), "version"),
        operations: [...OPERATIONS],
        builds: [
          { platform: hostPlatform(), digest: digestOf(readFileSync(program)) },
        ],
      },
      tools,
    };
    // Nobody but the maker may change what a launcher checks before it runs.
    chmodSync(program, 0o755);
    writeFileSync(
      join(staged, "manifest.json"),
      signedManifest(manifest, key),
      {
        mode: 0o644,
      },
    );
    writeFileSync(join(staged, "release.pub"), `${signerOf(key).text}\n`, {
      mode: 0o644,
    });
    renameSync(staged, out);
    return manifest;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

function toolFrom(written: string): LockedTool {
  const [id, root] = written.split("=", 2);
  const tool = TOOL_IDS.find((known) => known === id);
  if (tool === undefined || !root)
    throw new ReleaseError(`--tool ${written} is not <id>=<plugin root>`);
  return lockedTool(tool, resolve(root));
}

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        key: { type: "string" },
        sequence: { type: "string" },
        out: { type: "string" },
        tool: { type: "string", multiple: true },
      },
    },
    USAGE,
  );
  const sequence = Number(values.sequence);
  if (!values.key || !values.out) throw new ReleaseError(USAGE);
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new ReleaseError(`--sequence is a whole number from 1; ${USAGE}`);
  const manifest = await makeRelease({
    root: resolve(import.meta.dir, "..", "..", ".."),
    out: resolve(values.out),
    key: createPrivateKey(readFileSync(values.key)),
    sequence,
    tools: (values.tool ?? []).map(toolFrom),
  });
  console.log(
    `harness ${manifest.harness.version}, release ${sequence}: ${values.out}`,
  );
  return 0;
}

if (import.meta.main) cli(main);
