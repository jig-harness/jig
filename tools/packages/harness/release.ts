// Scope: making a release: the parts built from this checkout, and the signed
// list that names them (plugin/RECORDS.md). Without versions it is a build
// from a checkout, which says its commit and no release's number. With them,
// only the parts that changed since the release before are built, and the
// others are named again. It writes a new or empty directory that
// `jig install` reads, never replaces or removes a file there, and publishes
// nothing.
//
//   bun tools/packages/harness/release.ts --key <private key file> \
//     --sequence <n> --out <directory> --plugin <built plugin> [--tool <id>]...
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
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
import { walk } from "../../../lib/files.ts";
import { isRecord } from "../../../lib/record.ts";
import { archiveOf } from "../../../packages/harness/src/archive.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  fitProblem,
  HUB_PARTS,
  manifestText,
  type PartName,
  PROTOCOL,
  readManifest,
  type ReleasedFile,
  type ReleaseManifest,
  signedBytes,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import { operations } from "../../../packages/harness/src/operations.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import { TOOL_IDS, type ToolId } from "../../../packages/harness/src/tools.ts";
import { HUB_SCHEMA_VERSION } from "../../../packages/hub/src/storage/version.ts";
import {
  type Build,
  isReleased,
  versionOf,
} from "../../../packages/protocol/src/build-identity.ts";
import { buildPackage } from "../build-package.ts";
import { artifactDigest } from "../evidence.ts";
import { checkoutBuild } from "../release/identity.ts";
import {
  commitTree,
  inputsOf,
  PACKAGES,
  PRODUCT_NAMES,
  PRODUCTS,
  type ProductName,
  unlistedInputs,
} from "../release/inputs.ts";
import {
  type Plan,
  planRelease,
  THIS_BUN,
  type Versions,
} from "../release/plan.ts";
import {
  BUILD_FILE,
  buildFileText,
  buildPlugin,
  PLUGIN_MANIFESTS,
} from "../release/plugin.ts";
import { compileHarness, ReleaseError } from "./compile.ts";

const USAGE =
  "usage: bun tools/packages/harness/release.ts --key <private key file> --sequence <n> --out <directory> --plugin <built plugin> [--tool <id>]...";

/** How this platform's harness is named in a release directory. */
export const buildName = (): string => `jig-${hostPlatform()}`;
export const hostPlatform = (): string => `${process.platform}-${process.arch}`;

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

/** The release list's file, signed by `key`. */
export const signedManifest = (
  manifest: ReleaseManifest,
  key: KeyObject,
): string =>
  manifestText(manifest, {
    keyId: signerOf(key).id,
    value: sign(null, signedBytes(manifest), key).toString("base64"),
  });

/** The published release before this one: its list, and the folder with its files. */
export interface Earlier {
  readonly manifest: ReleaseManifest;
  readonly folder: string;
}

/** What makes this a release with numbers of its own. */
export interface Numbered {
  /** A new version for each product that gets one. */
  readonly versions: Versions;
  readonly previous?: Earlier;
  /** The products whose change notes ask the user to act. */
  readonly asksToAct?: readonly ProductName[];
  /** Whether this hub writes something that an older one cannot read. */
  readonly hasNoWayBack?: boolean;
  /** Whether a changed product without a number says the commit instead: a build that is not published. */
  readonly isDevelopment?: boolean;
}

export interface ReleaseRequest {
  /** The repository the parts are built from. */
  readonly root: string;
  readonly out: string;
  readonly key: KeyObject;
  readonly sequence: number;
  /** The release's day (UTC), as `2027-01-15`. */
  readonly date: string;
  /** For a build from a checkout, the built plugin's folder when it stands somewhere already; else it is built too. */
  readonly plugin?: string;
  /** The agent tools the release was tested with. */
  readonly tools: readonly ToolId[];
  readonly numbered?: Numbered;
  /** Changes the bundled program before it is compiled: how a test makes a successor whose program differs. */
  readonly edit?: (bundle: string) => string;
  /** The platforms `jig` is built for, such as `darwin-arm64`; this machine's when none is named. */
  readonly platforms?: readonly string[];
}

/** A release that somebody else signs. */
export type UnsignedRequest = Omit<ReleaseRequest, "key">;

/** Refuses an output folder that holds anything, so a release never replaces or removes a file. */
function freshFolder(out: string): void {
  if (existsSync(out) && readdirSync(out).length > 0)
    throw new ReleaseError(
      `${out} is not empty; a release is written into a new or empty folder`,
    );
  mkdirSync(dirname(out), { recursive: true });
}

/** A build in progress: what is asked, where the files go, and what each part says of itself. */
interface Work {
  readonly request: UnsignedRequest;
  readonly staged: string;
  readonly checkout: Build;
  readonly versions: Versions;
}

/** A temporary folder that is removed after `use`. */
async function inScratch<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "jig-release-part-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Puts one file of the release in place. */
function place(work: Work, name: string, bytes: Buffer): ReleasedFile {
  writeFileSync(join(work.staged, name), bytes, { mode: 0o644 });
  return { name, digest: digestOf(bytes), size: bytes.length };
}

/** The one archive of the folder at `dir`. */
function placeArchive(work: Work, part: PartName, dir: string): ReleasedFile {
  const archive = archiveOf(
    new Map(
      walk(dir).map((path) => [
        path.split(sep).join("/"),
        readFileSync(join(dir, path)),
      ]),
    ),
  );
  if (!archive.ok) throw new ReleaseError(archive.reason);
  return place(work, `jig-${part}.tar`, archive.value);
}

/** What a part built now says of itself. */
function facts({ request, checkout }: Work, build: Build) {
  if (checkout.commit === null)
    throw new ReleaseError("a release needs the commit it is built from");
  return {
    version: versionOf(build),
    commit: checkout.commit,
    bun: THIS_BUN,
    firstReleased: request.date,
  };
}

/** Builds a package, and refuses a bundle with a file that no change of it would be noticed by. */
async function buildHeld(
  work: Work,
  part: Exclude<PartName, "plugin">,
  build: Build,
  out: string,
): Promise<void> {
  const { root, numbered } = work.request;
  const { inputs } = await buildPackage(root, PACKAGES[part], out, build);
  if (numbered === undefined || build.commit === null) return;
  const missed = unlistedInputs(
    inputsOf(commitTree(root, build.commit), part),
    inputs,
  );
  if (missed.length > 0)
    throw new ReleaseError(
      `the ${part} holds ${missed.join(", ")}, which tools/packages/release/inputs.ts does not name`,
    );
}

function buildOf({ checkout, versions }: Work, product: ProductName): Build {
  const version = versions[product];
  return {
    ...checkout,
    version: version !== undefined && isReleased(version) ? version : null,
  };
}

/** Compiles the bundle in `dist` for `platform`. */
function placeProgram(
  work: Work,
  dist: string,
  platform: string,
): ReleasedFile {
  const name = `jig-${platform}`;
  const program = join(work.staged, name);
  compileHarness(
    dist,
    program,
    platform === hostPlatform() ? undefined : platform,
  );
  // Nobody but the maker may change what a launcher checks before it runs.
  chmodSync(program, 0o755);
  const bytes = readFileSync(program);
  return { name, platform, digest: digestOf(bytes), size: bytes.length };
}

const buildJig = (work: Work) =>
  inScratch(async (dist) => {
    const build = buildOf(work, "harness");
    await buildHeld(work, "jig", build, dist);
    const main = join(dist, "main.js");
    const { edit, platforms = [hostPlatform()] } = work.request;
    if (edit !== undefined)
      writeFileSync(main, edit(readFileSync(main, "utf8")));
    return {
      ...facts(work, build),
      files: platforms.map((platform) => placeProgram(work, dist, platform)),
    };
  });

const buildFolder = (
  work: Work,
  part: Exclude<PartName, "plugin" | "jig">,
  product: ProductName,
) =>
  inScratch(async (dist) => {
    const build = buildOf(work, product);
    await buildHeld(work, part, build, dist);
    return {
      ...facts(work, build),
      tree: `sha256:${artifactDigest(dist)}`,
      files: [placeArchive(work, part, dist)],
    };
  });

/** A field of a JSON file below the plugin. */
function pluginField(root: string, file: string, name: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(join(root, file), "utf8"));
  return isRecord(parsed) ? parsed[name] : undefined;
}

/** The directory of Jig's own tests, which no built plugin holds. */
const TESTS = "__tests__";

/** The built plugin at `root` as the list names it. */
function pluginPart(work: Work, root: string) {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  if (files.some((path) => path.split(sep).includes(TESTS)))
    throw new ReleaseError(
      `${root} holds ${TESTS}, so it is a source tree; pass the plugin/ folder that bun tools/packages/release/plugin.ts <directory> writes`,
    );
  const build = buildOf(work, "plugin");
  const other = PLUGIN_MANIFESTS.find(
    (file) => pluginField(root, file, "version") !== versionOf(build),
  );
  if (
    other !== undefined ||
    readFileSync(join(root, BUILD_FILE), "utf8") !== buildFileText(build)
  )
    throw new ReleaseError(
      `the plugin at ${root} is no build of this checkout: ${other ?? BUILD_FILE} does not say ${versionOf(build)}`,
    );
  const tree = pluginTreeDigest(root);
  if (!tree.ok) throw new ReleaseError(tree.reason);
  return {
    ...facts(work, build),
    tree: tree.value,
    files: [placeArchive(work, "plugin", root)],
    tools: work.request.tools,
    requires: pluginField(
      root,
      "runtime/operations.json",
      "requires",
    ) as readonly string[],
  };
}

const buildPluginPart = (work: Work) =>
  inScratch(async (dir) => {
    const { root, plugin } = work.request;
    return pluginPart(
      work,
      plugin ?? buildPlugin(root, join(dir, "plugin"), buildOf(work, "plugin")),
    );
  });

/** Copies the files of the parts that did not change. One that is published may stay where it is. */
function keepFiles(
  work: Work,
  { kept }: Plan,
  previous: Earlier | undefined,
): void {
  for (const file of Object.values(kept).flatMap(({ files }) => files)) {
    const from = join(previous?.folder ?? "", file.name);
    if (!existsSync(from) && file.url !== undefined) continue;
    const placed = place(work, file.name, readFileSync(from));
    if (placed.digest !== file.digest)
      throw new ReleaseError(`${from} is not the file its release names`);
    if (file.platform !== undefined)
      chmodSync(join(work.staged, file.name), 0o755);
  }
}

type FolderPart = ReleaseManifest["parts"]["dispatcher"];

/** Builds what the plan asks for and names the rest again. */
async function partsOf(
  work: Work,
  plan: Plan,
): Promise<ReleaseManifest["parts"]> {
  keepFiles(work, plan, work.request.numbered?.previous);
  const { kept } = plan;
  const hub: Partial<Record<(typeof HUB_PARTS)[number], FolderPart>> = {};
  for (const name of plan.versions.hub === undefined ? [] : HUB_PARTS)
    hub[name] = kept[name] ?? (await buildFolder(work, name, "hub"));
  return {
    plugin: kept.plugin ?? (await buildPluginPart(work)),
    jig: kept.jig ?? (await buildJig(work)),
    dispatcher:
      kept.dispatcher ?? (await buildFolder(work, "dispatcher", "harness")),
    ...hub,
  };
}

/** Each product with its version, and the newest release that asked its users to act. */
function productsOf(
  { request: { sequence, numbered }, checkout }: Work,
  plan: Plan,
): ReleaseManifest["products"] {
  const said = (product: ProductName) => {
    const before =
      numbered?.previous?.manifest.products[product]?.actionRelease;
    const actionRelease = numbered?.asksToAct?.includes(product)
      ? sequence
      : before;
    return {
      version: plan.versions[product] ?? versionOf(checkout),
      ...(actionRelease === undefined ? {} : { actionRelease }),
    };
  };
  return {
    plugin: said("plugin"),
    harness: said("harness"),
    ...(plan.versions.hub === undefined ? {} : { hub: said("hub") }),
  };
}

/** What the list says of the hub's database, when it has a hub. */
function hubOf(
  { sequence, numbered }: UnsignedRequest,
  plan: Plan,
): Pick<ReleaseManifest, "hub"> {
  if (plan.versions.hub === undefined) return {};
  const before = numbered?.previous?.manifest.hub;
  // Files that were named before read what they always read.
  if (before !== undefined && !plan.built.includes("hub"))
    return { hub: before };
  return {
    hub: {
      databaseForm: HUB_SCHEMA_VERSION,
      oldestRelease:
        before === undefined || numbered?.hasNoWayBack
          ? sequence
          : before.oldestRelease,
    },
  };
}

/** Refuses to build `jig` anew for fewer platforms than the release before has it for, which this one would lose. */
function checkPlatforms(
  { sequence, parts }: ReleaseManifest,
  platforms: readonly string[] = [hostPlatform()],
): void {
  const lost = parts.jig.files
    .map(({ platform }) => String(platform))
    .filter((platform) => !platforms.includes(platform));
  if (lost.length > 0)
    throw new ReleaseError(
      `release ${sequence} has jig for ${lost.join(" and ")}, and this build makes it for ${platforms.join(" and ")} alone`,
    );
}

/** Refuses a release with versions that is not built from one commit, as a whole, after the release before. */
function checkNumbered(
  { plugin, sequence }: UnsignedRequest,
  { versions, previous }: Numbered,
  { changed }: Build,
): void {
  if (plugin !== undefined)
    throw new ReleaseError(
      "a release with a version builds the plugin from its commit, and takes no folder for it",
    );
  if (changed)
    throw new ReleaseError(
      "a release with a version is built from a commit, and this checkout has changes",
    );
  const odd = PRODUCT_NAMES.find(
    (name) => versions[name] !== undefined && !isReleased(versions[name]),
  );
  if (odd !== undefined)
    throw new ReleaseError(`${versions[odd]} is no version for the ${odd}`);
  if (previous !== undefined && previous.manifest.sequence >= sequence)
    throw new ReleaseError(
      `release ${sequence} does not come after release ${previous.manifest.sequence}`,
    );
}

/** What is built: everything in a checkout, and in a numbered release what changed. */
function planOf(request: UnsignedRequest, checkout: Build): Plan {
  const { root, numbered } = request;
  if (numbered === undefined)
    return {
      built: [...PRODUCTS.plugin, ...PRODUCTS.harness],
      kept: {},
      versions: {},
    };
  checkNumbered(request, numbered, checkout);
  if (checkout.commit === null)
    throw new ReleaseError("a release needs the commit it is built from");
  const { versions, previous } = numbered;
  const plan = planRelease(
    root,
    commitTree(root, checkout.commit),
    versions,
    previous?.manifest,
    THIS_BUN,
    numbered.isDevelopment === true ? versionOf(checkout) : undefined,
  );
  if (previous !== undefined && plan.built.includes("jig"))
    checkPlatforms(previous.manifest, request.platforms);
  return plan;
}

/** Refuses a list that no machine would take, before anything of it is in place. */
function checkReadable(text: string, key: KeyObject): void {
  const trusted = trustedKey(signerOf(key).text);
  const read = trusted.ok
    ? readManifest(Buffer.from(text), trusted.value)
    : trusted;
  const problem = read.ok ? fitProblem(read.value) : read;
  if (problem !== undefined) throw new ReleaseError(problem.reason);
}

/**
 * Writes the files of a release into a new folder beside `out`, has `finish`
 * add what belongs to them, and only then puts the folder at `out`.
 */
async function stageRelease(
  request: UnsignedRequest,
  finish: (staged: string, manifest: ReleaseManifest) => void,
): Promise<ReleaseManifest> {
  const { root, out, sequence, date } = request;
  freshFolder(out);
  const checkout = checkoutBuild(root);
  const plan = planOf(request, checkout);
  const staged = mkdtempSync(join(dirname(out), ".jig-release-"));
  try {
    generateProtocol(root);
    const work = { request, staged, checkout, versions: plan.versions };
    const parts = await partsOf(work, plan);
    const manifest: ReleaseManifest = {
      sequence,
      date,
      protocolVersion: PROTOCOL,
      operations: operations(),
      products: productsOf(work, plan),
      parts,
      ...hubOf(request, plan),
    };
    finish(staged, manifest);
    renameSync(staged, out);
    return manifest;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** Builds and signs a release into the new or empty folder `out`; returns its list. */
export const makeRelease = (
  request: ReleaseRequest,
): Promise<ReleaseManifest> =>
  stageRelease(request, (staged, manifest) => {
    const { key } = request;
    const text = signedManifest(manifest, key);
    checkReadable(text, key);
    writeFileSync(join(staged, "manifest.json"), text, { mode: 0o644 });
    writeFileSync(join(staged, "release.pub"), `${signerOf(key).text}\n`, {
      mode: 0o644,
    });
  });

/** Builds a release's files into the new or empty folder `out` for somebody else to sign; returns the list that names them. */
export const makeUnsignedRelease = (
  request: UnsignedRequest,
): Promise<ReleaseManifest> =>
  stageRelease(request, (_, manifest) => {
    // A key of this moment, so a list that no machine would take is never handed on.
    const { privateKey } = generateKeyPairSync("ed25519");
    checkReadable(signedManifest(manifest, privateKey), privateKey);
  });

function toolNamed(written: string): ToolId {
  const tool = TOOL_IDS.find((known) => known === written);
  if (tool === undefined)
    throw new ReleaseError(
      `--tool ${written} is none of ${TOOL_IDS.join(", ")}`,
    );
  return tool;
}

/** Today, as a release's list writes it. */
export const today = (): string => Temporal.Now.plainDateISO("UTC").toString();

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        key: { type: "string" },
        sequence: { type: "string" },
        out: { type: "string" },
        plugin: { type: "string" },
        tool: { type: "string", multiple: true },
      },
    },
    USAGE,
  );
  const sequence = Number(values.sequence);
  if (!values.key || !values.out || !values.plugin)
    throw new ReleaseError(USAGE);
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new ReleaseError(`--sequence is a whole number from 1; ${USAGE}`);
  const manifest = await makeRelease({
    root: resolve(import.meta.dir, "..", "..", ".."),
    out: resolve(values.out),
    key: createPrivateKey(readFileSync(values.key)),
    sequence,
    date: today(),
    plugin: resolve(values.plugin),
    tools: values.tool?.map(toolNamed) ?? TOOL_IDS,
  });
  console.log(
    `harness ${manifest.products.harness.version}, release ${sequence}: ${values.out}`,
  );
  return 0;
}

if (import.meta.main) cli(main);
