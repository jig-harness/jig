// Scope: what goes into each part of a release, the one definition that the
// build and the changelog check share. A part has changed when one of these
// differs: a source file its bundle reaches, a locked dependency it bundles,
// Bun, or the code that builds it. A test or a document is none of them, unless
// a bundle holds its text. The plugin is not bundled: it is its shipped files,
// less the READMEs, which are written for people.
//
// It is read from a commit's own objects, so two commits are compared without
// a checkout. `buildPackage` is held to it by `unlistedInputs`: a file that a
// bundle takes in and this misses stops the build.
import { posix } from "node:path";
import type {
  PartName,
  ReleaseManifest,
} from "../../../packages/harness/src/manifest.ts";
import { isRecord } from "../../../lib/record.ts";
import { resolveImport, SOURCE } from "../../../scripts/import-graph.ts";
import { git, isShipped } from "../../plugin/artifact.ts";
import { lockClosure } from "../inputs.ts";

/** A part whose inputs cannot be read. */
export class InputsError extends Error {
  override name = "InputsError";
}

/** The parts of each product; `jig` and the dispatcher share one version line. */
export const PRODUCTS = {
  plugin: ["plugin"],
  harness: ["jig", "dispatcher"],
  hub: ["hub", "dashboard", "front", "integration"],
} as const satisfies Record<
  keyof ReleaseManifest["products"],
  readonly PartName[]
>;
export type ProductName = keyof typeof PRODUCTS;
export const PRODUCT_NAMES = Object.keys(PRODUCTS) as ProductName[];

/** The package each bundled part is built from. */
export const PACKAGES: Readonly<
  Record<Exclude<PartName, "plugin">, `packages/${string}`>
> = {
  jig: "packages/harness",
  dispatcher: "packages/dispatcher",
  hub: "packages/hub",
  dashboard: "packages/app",
  front: "packages/front",
  integration: "packages/integration",
};

const BUILDER = "tools/packages/build-package.ts";
const COMPILER = "tools/packages/harness/compile.ts";
const ARCHIVER = "packages/harness/src/archive.ts";
const STAMPER = "tools/packages/release/plugin.ts";
/** What writes the protocol's generated code, which every bundle holds. */
const GENERATOR = "packages/protocol/";

/** The files of one state of the repository, by path, each with its blob's name. */
export interface Tree {
  readonly blobs: ReadonlyMap<string, string>;
  /** A file's text. */
  read(path: string): string;
}

/** The trees that were read, by repository and full commit name: neither ever changes. */
const trees = new Map<string, Tree>();

/** The tree of `commit`, from the repository's objects. */
export function commitTree(repo: string, commit: string): Tree {
  if (!/^[0-9a-f]{40}$/.test(commit)) return readTree(repo, commit);
  const key = `${repo}\0${commit}`;
  const known = trees.get(key) ?? readTree(repo, commit);
  trees.set(key, known);
  return known;
}

function readTree(repo: string, commit: string): Tree {
  const blobs = new Map<string, string>();
  const listing = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  for (const record of listing.split("\0")) {
    const tab = record.indexOf("\t");
    const [, type, sha] = record.slice(0, Math.max(tab, 0)).split(" ");
    if (type === "blob" && sha !== undefined)
      blobs.set(record.slice(tab + 1), sha);
  }
  let texts: ReadonlyMap<string, string> | undefined;
  return {
    blobs,
    read(path) {
      const sha = blobs.get(path);
      if (sha === undefined) throw new InputsError(`${commit} has no ${path}`);
      // One call for every file that is read: a call for each takes seconds.
      texts ??= blobTexts(
        repo,
        [...blobs].flatMap(([each, blob]) => (isRead(each) ? [blob] : [])),
      );
      return texts.get(sha) ?? git(repo, ["cat-file", "blob", sha]);
    },
  };
}

/** Whether a tree's reader may ask for the text of `path`. */
const isRead = (path: string): boolean =>
  /^(?:packages|plugin|lib)\/.*\.(?:[cm]?tsx?|json)$/.test(path) ||
  ["bun.lock", "mise.toml", "tsconfig.json"].includes(path);

/** The texts of these blobs, by name. */
function blobTexts(
  repo: string,
  shas: readonly string[],
): ReadonlyMap<string, string> {
  const answer = Buffer.from(
    git(repo, ["cat-file", "--batch"], `${shas.join("\n")}\n`),
  );
  const texts = new Map<string, string>();
  for (let at = 0; at < answer.length; ) {
    const end = answer.indexOf("\n", at);
    const [sha = "", , size] = answer.toString("utf8", at, end).split(" ");
    const from = end + 1;
    at = from + Number(size) + 1;
    if (!Number.isSafeInteger(at))
      throw new InputsError(`git does not have the file ${sha}`);
    texts.set(sha, answer.toString("utf8", from, at - 1));
  }
  return texts;
}

/** One part's inputs: what each is called, and what it is. */
export type Inputs = ReadonlyMap<string, string>;

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

/** The Bun that `tree` pins for its builds. */
export function pinnedBun(tree: Tree): string {
  const pin = field(
    field(Bun.TOML.parse(tree.read("mise.toml")), "tools"),
    "bun",
  );
  if (typeof pin !== "string")
    throw new InputsError("mise.toml pins no version of bun");
  return pin;
}

/** The workspace's packages: each name with its folder and its exports. */
function workspace(tree: Tree) {
  const found = new Map<string, { dir: string; exports: unknown }>();
  for (const path of tree.blobs.keys()) {
    const dir = /^(packages\/[^/]+)\/package\.json$/.exec(path)?.[1];
    if (dir === undefined) continue;
    const manifest: unknown = JSON.parse(tree.read(path));
    const name = field(manifest, "name");
    if (typeof name === "string")
      found.set(name, { dir, exports: field(manifest, "exports") });
  }
  return found;
}

const isTest = (path: string): boolean =>
  /(?:^|\/)__tests__\/|\.test\.[cm]?tsx?$/.test(path);

/** `react/jsx-runtime` and `@s/p/deep` by the package they belong to. */
const packageOf = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const scanners = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** What each module imports, by its blob's name, as most are the same in two commits. */
const scanned = new Map<string, readonly string[]>();

/** What the module at `path` imports at run time; imports of types alone are left out. */
function importsOf(tree: Tree, path: string): readonly string[] {
  const loader = path.endsWith("x") ? "tsx" : "ts";
  const key = `${loader} ${tree.blobs.get(path) ?? ""}`;
  const known =
    scanned.get(key) ??
    scanners[loader]
      // The scanner takes no first line that names a program.
      .scanImports(tree.read(path).replace(/^#!.*/, ""))
      .map(({ path: specifier }) => specifier);
  scanned.set(key, known);
  return known;
}

/** The files and the registry packages that the modules `entries` reach. */
function reached(tree: Tree, entries: readonly string[]) {
  const packages = workspace(tree);
  const paths = new Set(tree.blobs.keys());
  const files = new Set<string>();
  const registry = new Set<string>();
  const queue = [...entries];
  const follow = (from: string, specifier: string): void => {
    if (/^(?:node|bun):|^bun$/.test(specifier)) return;
    if (specifier.startsWith(".")) {
      const to = resolveImport(from, specifier, paths);
      // Generated code is in no commit; what writes it is an input of its own.
      if (to !== null) queue.push(to);
      else if (!/(?:^|\/)generated\//.test(specifier))
        throw new InputsError(
          `${from} imports ${specifier}, which is not there`,
        );
      return;
    }
    const name = packageOf(specifier);
    const own = packages.get(name);
    if (own === undefined) {
      registry.add(name);
      return;
    }
    files.add(`${own.dir}/package.json`);
    const target = field(own.exports, `.${specifier.slice(name.length)}`);
    if (typeof target !== "string")
      throw new InputsError(
        `${from} imports ${specifier}, which ${name} does not export`,
      );
    const to = posix.join(own.dir, target);
    if (paths.has(to)) queue.push(to);
  };
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (files.has(path)) continue;
    files.add(path);
    if (!SOURCE.test(path)) continue;
    for (const specifier of importsOf(tree, path)) follow(path, specifier);
  }
  return { files, registry };
}

/** The modules a part's bundles start from, and the files copied beside them. */
function entriesOf(tree: Tree, dir: string): string[] {
  const src = `${dir}/src/`;
  const below = [...tree.blobs.keys()].filter(
    (path) => path.startsWith(src) && !isTest(path),
  );
  if (dir === PACKAGES.dashboard)
    // The page's other entries, its styles and its static files.
    return below.filter(
      (path) =>
        ["main.ts", "relay.ts", "sw.ts"].includes(path.slice(src.length)) ||
        !/\.(?:tsx?|md)$/.test(path),
    );
  return below.filter(
    (path) =>
      path === `${src}main.ts` ||
      // The hub's program holds its worker for PostgreSQL as text.
      (dir === PACKAGES.hub && path.endsWith("/session-worker.ts")),
  );
}

/** What builds the part: the options are in its code. */
const buildersOf = (part: PartName): string[] => [
  ...(part === "jig" ? [COMPILER] : [ARCHIVER]),
  ...(part === "plugin" ? ["tools/plugin/artifact.ts", STAMPER] : [BUILDER]),
];

const TSCONFIG = "tsconfig.json";

/** The compiler options that Bun builds `path` with: the nearest `tsconfig.json` above it, and every file that one extends. */
function optionsOf(tree: Tree, path: string): string[] {
  let dir = posix.dirname(path);
  while (dir !== "." && !tree.blobs.has(posix.join(dir, TSCONFIG)))
    dir = posix.dirname(dir);
  const nearest = posix.join(dir, TSCONFIG);
  const found = new Set(tree.blobs.has(nearest) ? [nearest] : []);
  // A set also gives what is added while it is walked.
  for (const at of found) {
    const base = field(Bun.JSONC.parse(tree.read(at)), "extends") ?? [];
    for (const each of [base].flat()) {
      const to = posix.join(posix.dirname(at), String(each));
      if (!tree.blobs.has(to))
        throw new InputsError(`${at} extends ${each}, which is no file here`);
      found.add(to);
    }
  }
  return [...found];
}

/** The source files of a part, by their paths. */
function filesOf(
  tree: Tree,
  part: PartName,
): { files: string[]; registry: ReadonlySet<string> } {
  if (part === "plugin")
    return {
      files: [...tree.blobs.keys()].filter(
        (path) =>
          path.startsWith("plugin/") &&
          isShipped(path) &&
          posix.basename(path) !== "README.md",
      ),
      registry: new Set(),
    };
  const dir = PACKAGES[part];
  const { files, registry } = reached(tree, entriesOf(tree, dir));
  const folders = new Map(
    [...files].map((path) => [posix.dirname(path), path]),
  );
  const settings = [
    "package.json",
    `${dir}/package.json`,
    ...[...folders.values()].flatMap((path) => optionsOf(tree, path)),
    ...[...tree.blobs.keys()].filter(
      (path) =>
        path.startsWith(GENERATOR) &&
        !isTest(path) &&
        !path.endsWith(".md") &&
        /^(?:scripts|schema|src\/contract)\//.test(
          path.slice(GENERATOR.length),
        ),
    ),
  ].filter((path) => tree.blobs.has(path));
  return { files: [...files, ...settings], registry };
}

/** Everything that goes into `part` in this state of the repository. */
export function inputsOf(
  tree: Tree,
  part: PartName,
  bun = pinnedBun(tree),
): Inputs {
  const { files, registry } = filesOf(tree, part);
  const inputs = new Map<string, string>();
  for (const path of [...new Set([...files, ...buildersOf(part)])].sort())
    inputs.set(path, tree.blobs.get(path) ?? "missing");
  // The plugin's files are copied as they are, whichever Bun copies them.
  if (part === "plugin") return inputs;
  inputs.set("bun", bun);
  const lock = tree.read("bun.lock");
  const entries = field(Bun.JSONC.parse(lock), "packages");
  for (const key of [...lockClosure(lock, [...registry])].sort())
    inputs.set(`bun.lock: ${key}`, JSON.stringify(field(entries, key)));
  return inputs;
}

/** The inputs that differ between two states, by name. */
export const changedInputs = (before: Inputs, now: Inputs): string[] =>
  [...new Set([...before.keys(), ...now.keys()])]
    .filter((name) => before.get(name) !== now.get(name))
    .sort();

/** Each product with the inputs of its parts that differ between two trees: what the changelog check asks. */
export function changedProducts(
  before: Tree,
  now: Tree,
): ReadonlyMap<ProductName, readonly string[]> {
  const changed = new Map<ProductName, readonly string[]>();
  for (const product of PRODUCT_NAMES) {
    const names = PRODUCTS[product].flatMap((part) =>
      changedInputs(inputsOf(before, part), inputsOf(now, part)),
    );
    if (names.length > 0) changed.set(product, [...new Set(names)].sort());
  }
  return changed;
}

/** The files a bundle took in that `inputs` does not name, which would change a part unseen. */
export const unlistedInputs = (
  inputs: Inputs,
  bundled: readonly string[],
): string[] =>
  bundled.filter(
    (path) =>
      !inputs.has(path) &&
      !path.startsWith("node_modules/") &&
      !path.startsWith(`${GENERATOR}generated/`),
  );
