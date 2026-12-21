// Scope: Git's built-in conversions from committed blobs to checkout bytes.
// The conversion process has a private index, worktree and config. It cannot
// see local attributes, filter commands, or anything from the prepared tree.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, EOL, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Malformed } from "./malformed.ts";
import { errorName } from "./refusal.ts";
import { type Checkpoint, checkPoint, Stopped } from "./time.ts";

export type ConversionConfig = ReadonlyMap<string, string>;

interface Place {
  readonly workspace: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

interface BlobEntry {
  readonly mode: number;
  readonly sha: string;
  readonly path: string;
}

type Problem = { readonly problem: string };
const problem = (message: string): Problem => ({ problem: message });

function git(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  checkpoint?: Checkpoint,
  input?: string,
): Promise<string> {
  const program = process.env.JIG_CHECKOUT_GIT ?? "/usr/bin/git";
  if (!isAbsolute(program))
    return Promise.reject(
      new Malformed("has no absolute path to the configured Git executable"),
    );
  const controller = new AbortController();
  const stopped = () => {
    try {
      checkPoint(checkpoint);
      return undefined;
    } catch (error) {
      return error;
    }
  };
  checkPoint(checkpoint);
  return new Promise((resolve, reject) => {
    let ending: unknown;
    const child = execFile(
      program,
      args,
      {
        cwd,
        env: { ...env, PATH: "/usr/bin:/bin" },
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 << 20,
        signal: controller.signal,
      },
      (error, stdout) => {
        clearInterval(timer);
        if (error && !(args[0] === "config" && error.code === 1))
          reject(ending ?? error);
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {
      // A Git error can close stdin early. The exit callback reports it.
    });
    child.stdin?.end(input);
    const timer = setInterval(() => {
      ending = stopped();
      if (ending !== undefined) {
        clearInterval(timer);
        controller.abort();
      }
    }, 25);
  });
}

/** Only these settings travel into the isolated repository the agent stages in. */
async function conversionConfig(
  place: Place,
  checkpoint?: Checkpoint,
): Promise<ConversionConfig> {
  const found = await git(
    [
      "config",
      "--null",
      "--type=bool-or-str",
      "--get-regexp",
      "^core\\.(autocrlf|eol)$",
    ],
    place.workspace,
    { ...process.env, GIT_DIR: place.gitDir, GIT_COMMON_DIR: place.commonDir },
    checkpoint,
  );
  const settings = new Map<string, string>();
  for (const entry of found.split("\0")) {
    if (entry === "") continue;
    const [key, raw = "true"] = entry.split("\n", 2);
    const value = raw.toLowerCase();
    if (key === "core.autocrlf" && /^(true|false|input)$/.test(value))
      settings.set(key, value);
    else if (key === "core.eol" && /^(lf|crlf|native)$/.test(value))
      settings.set(key, value);
    else throw new Malformed("has an invalid Git line-ending setting");
  }
  return settings;
}

function defaultsToCrlf(config: ConversionConfig): boolean {
  if (config.get("core.autocrlf") === "input") return false;
  const eol = config.get("core.eol") ?? "native";
  return eol === "crlf" || (eol === "native" && EOL === "\r\n");
}

function canConvert(
  name: string | undefined,
  value: string | undefined,
  defaultCrlf: boolean,
) {
  // With LF output Git leaves the blob's line endings as stored.
  return (
    name === "ident" ||
    name === "working-tree-encoding" ||
    (name === "eol" && value === "crlf") ||
    (defaultCrlf && (name === "text" || name === "crlf"))
  );
}

async function convertedPaths(
  paths: readonly string[],
  directory: string,
  env: NodeJS.ProcessEnv,
  config: ConversionConfig,
  checkpoint?: Checkpoint,
): Promise<Pick<CheckoutConversions, "paths" | "filters"> | Problem> {
  const filters = new Map<string, string>();
  if (paths.length === 0) return { paths: new Set(), filters };
  const attrs = await git(
    ["check-attr", "--cached", "-z", "--stdin", "--all"],
    directory,
    env,
    checkpoint,
    `${paths.join("\0")}\0`,
  );
  const fields = attrs.split("\0");
  if (fields.length % 3 !== 1)
    return problem("cannot read the committed Git attributes");
  const defaultCrlf = defaultsToCrlf(config);
  const converted = new Set<string>();
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const path = fields[at] as string;
    const name = fields[at + 1];
    const value = fields[at + 2];
    if (name === "filter" && value !== "set" && value !== "unset")
      filters.set(path, value ?? "");
    if (canConvert(name, value, defaultCrlf)) converted.add(path);
  }
  return {
    paths: config.get("core.autocrlf") === "true" ? new Set(paths) : converted,
    filters,
  };
}

function attributesFile({ path }: BlobEntry): boolean {
  return path === ".gitattributes" || path.endsWith("/.gitattributes");
}

/**
 * Pack the named blobs without opening the source repository's config or
 * writing to it: Git begins a pack in its own object directory and renames it.
 * Git's index verification recomputes the object IDs before the pack is used.
 */
async function copyBlobs(
  source: string,
  worktree: string,
  env: NodeJS.ProcessEnv & { readonly GIT_DIR: string },
  entries: readonly BlobEntry[],
  copied: Set<string>,
  checkpoint?: Checkpoint,
): Promise<void> {
  const shas = new Set(
    entries.map(({ sha }) => sha).filter((sha) => !copied.has(sha)),
  );
  if (shas.size === 0) return;
  const target = join(env.GIT_DIR, "objects", "pack", "pack");
  const pack = (
    await git(
      [
        "-c",
        "core.bigFileThreshold=64m",
        "pack-objects",
        "--window=0",
        "--threads=1",
        target,
      ],
      worktree,
      // Quoted, because a plain value ends at a colon.
      { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(source) },
      checkpoint,
      `${[...shas].join("\n")}\n`,
    )
  ).trim();
  if (!/^[0-9a-f]{40}$/.test(pack))
    throw new Malformed("cannot copy the committed blobs for checkout");
  await git(
    [
      "-c",
      "core.bigFileThreshold=64m",
      "index-pack",
      "--verify",
      "--threads=1",
      `${target}-${pack}.pack`,
    ],
    worktree,
    env,
    checkpoint,
  );
  for (const sha of shas) copied.add(sha);
}

export interface CheckoutConversions {
  readonly config: ConversionConfig;
  readonly directory?: string;
  readonly paths: ReadonlySet<string>;
  /** Paths whose attributes name an external filter, with its name. It never runs here. */
  readonly filters: ReadonlyMap<string, string>;
  [Symbol.dispose](): void;
}

export async function checkoutConversions(
  place: Place,
  entries: readonly BlobEntry[],
  checkpoint?: Checkpoint,
): Promise<CheckoutConversions | Problem> {
  let scratch: string | undefined;
  let keep = false;
  try {
    const config = await conversionConfig(place, checkpoint);
    const attributes = entries.filter(attributesFile);
    if (attributes.length === 0 && config.get("core.autocrlf") !== "true")
      return {
        config,
        paths: new Set(),
        filters: new Map(),
        [Symbol.dispose]() {
          // The raw-blob case has no temporary checkout.
        },
      };
    scratch = mkdtempSync(join(tmpdir(), "jig-checkout-bytes-"));
    const gitDir = join(scratch, "git");
    const directory = join(scratch, "files");
    const worktree = join(scratch, "worktree");
    mkdirSync(worktree);
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    mkdirSync(join(gitDir, "objects", "pack"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/checkout\n");
    writeFileSync(
      join(gitDir, "config"),
      `[core]\n\tattributesFile = ${devNull}\n`,
    );
    const env = {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: worktree,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    };
    const copied = new Set<string>();
    const source = join(place.commonDir, "objects");
    await copyBlobs(source, worktree, env, attributes, copied, checkpoint);
    const index = entries
      .map(({ mode, sha, path }) => `${mode.toString(8)} ${sha}\t${path}\0`)
      .join("");
    await git(
      ["update-index", "-z", "--index-info"],
      worktree,
      env,
      checkpoint,
      index,
    );
    const selected = await convertedPaths(
      entries.map(({ path }) => path),
      worktree,
      env,
      config,
      checkpoint,
    );
    if ("problem" in selected) return selected;
    const { paths, filters } = selected;
    await copyBlobs(
      source,
      worktree,
      env,
      entries.filter(({ path }) => paths.has(path)),
      copied,
      checkpoint,
    );
    if (paths.size !== 0)
      await git(
        [
          ...[...config].flatMap(([key, value]) => ["-c", `${key}=${value}`]),
          "checkout-index",
          `--prefix=${directory}/`,
          "-z",
          "--stdin",
        ],
        worktree,
        env,
        checkpoint,
        `${[...paths].join("\0")}\0`,
      );
    const root = scratch;
    keep = true;
    return {
      config,
      directory,
      paths,
      filters,
      [Symbol.dispose]() {
        rmSync(root, { force: true, recursive: true });
      },
    };
  } catch (error) {
    if (error instanceof Stopped) throw error;
    if (error instanceof Malformed) return problem(error.message);
    return problem(
      `cannot determine its Git checkout bytes (${errorName(error)})`,
    );
  } finally {
    if (scratch !== undefined && !keep)
      rmSync(scratch, { force: true, recursive: true });
  }
}
