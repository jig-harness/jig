// Scope: holds the ignore matcher to the real `git check-ignore` over random
// rule files and paths. A seed makes a run repeatable; the hostile and the
// ordinary lines are mixed, so the same table of atoms finds the places where
// the matcher and git part ways.
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { GitObjects } from "../../../packages/harness/src/git-objects.ts";
import {
  type GitIgnore,
  gitIgnore,
  type IgnoreEntry,
} from "../../../packages/harness/src/git-ignore.ts";
import { generator } from "../../blind-reading/shuffle.ts";
import { GIT, git } from "./git-fixture.ts";

/** The files the commit holds with their mode and object, from the index. */
export function committedFiles(repository: string): Map<string, IgnoreEntry> {
  const listed = git(repository, ["ls-files", "-s", "-z"]);
  const out = new Map<string, IgnoreEntry>();
  for (const line of listed.split("\0")) {
    const match = /^(\d+) ([0-9a-f]{40}) \d\t(.+)$/s.exec(line);
    if (match !== null)
      out.set(match[3] as string, {
        mode: Number.parseInt(match[1] as string, 8),
        sha: match[2] as string,
      });
  }
  return out;
}

/** The paths among `paths` (below `cwd`) real git ignores, by the pattern git names for each. */
export function gitIgnores(cwd: string, paths: readonly string[]): Set<string> {
  const ran = Bun.spawnSync(
    [GIT, "check-ignore", "--no-index", "-z", "-v", "-n", "--stdin"],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdin: Buffer.from(`${paths.join("\0")}\0`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  // 0 when some path is ignored, 1 when none is; anything else is a failure.
  if (ran.exitCode !== 1)
    expectSpawnExit(
      { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr },
      0,
      "git check-ignore",
    );
  const fields = ran.stdout.toString("utf8").split("\0");
  const records = (fields.length - 1) / 4;
  if (records !== paths.length)
    throw new Error(
      `git check-ignore answered ${records} of ${paths.length} paths`,
    );
  const ignored = new Set<string>();
  for (let at = 0; at + 3 < fields.length; at += 4) {
    const pattern = fields[at + 2] as string;
    if (pattern !== "" && !pattern.startsWith("!"))
      ignored.add(fields[at + 3] as string);
  }
  return ignored;
}

type Random = () => number;
const pick = <T>(random: Random, from: readonly T[]): T =>
  from[Math.floor(random() * from.length)] as T;

const DIRECTORY_NAMES = [
  "a",
  "b",
  "d",
  "build",
  "sub",
  "node_modules",
  "é",
  "a b",
  "#h",
  "!b",
  "[x]",
];
const FILE_NAMES = [
  "f",
  "g",
  "a.o",
  "x.log",
  "keep",
  "ab",
  "*s",
  "b ",
  "x\\y",
  "node_moduleA",
  "node_modules2",
  "e",
];

/** The pieces a pattern line is built from, every kind of rule the module reads. */
const ATOMS = [
  "a",
  "b",
  "d",
  "f",
  "build",
  "node_modules",
  "x.log",
  "*",
  "**",
  "?",
  "a*",
  "*.o",
  "*.log",
  "[a-c]",
  "[!a-c]*",
  "[^a]",
  "[[:lower:]]",
  "[[:alpha:]]*",
  "[[:upper:]]",
  "[]a]",
  "[a-]",
  "[\\]]",
  "\\*",
  "\\?",
  "\\[",
  "\\#",
  "\\!",
  "\\ ",
  "é*",
  "node_module[[:lower:]]",
  "[n]ode_modules",
  "[/n]ode_modules",
  "[!/]",
  "[:",
  "[[:",
  "[[:x:]]",
  "[[:]",
  "[[::]]",
  "[a",
  "\\/",
  "/",
  "!",
  "#",
  "\\",
  " ",
];

/** A line of whatever the atoms make of it. */
function garbageLine(random: Random): string {
  let raw = "";
  for (let n = 1 + Math.floor(random() * 5); n > 0; n -= 1)
    raw += pick(random, ATOMS);
  return raw;
}

/** A line with a leading slash, a negation and a trailing slash now and then. */
function patternLine(random: Random): string {
  const segments: string[] = [];
  for (let n = 1 + Math.floor(random() * 3); n > 0; n -= 1)
    segments.push(pick(random, ATOMS.slice(0, 40)));
  const lead = random() < 0.2 ? "/" : "";
  const end = random() < 0.3 ? "/" : "";
  return `${random() < 0.25 ? "!" : ""}${lead}${segments.join("/")}${end}`;
}

/** What may follow a line: a carriage return, a NUL byte, spaces. */
function tailOf(random: Random): string {
  const tail = random();
  if (tail < 0.04) return "\r";
  if (tail < 0.08) return "\0x";
  return tail < 0.12 ? "  " : "";
}

/** A rule line: mostly well formed, sometimes whatever the atoms make of it. */
function lineOf(random: Random): string {
  if (random() < 0.05) return pick(random, ["", "# note", "   ", "\\#a"]);
  if (random() < 0.25) return garbageLine(random);
  return `${patternLine(random)}${tailOf(random)}`;
}

interface RuleSet {
  readonly files: Readonly<Record<string, string>>;
  /** Paths below the set's directory, and whether each is a directory. */
  readonly paths: readonly { path: string; directory: boolean }[];
}

function ruleSetOf(random: Random, name: string, pathCount: number): RuleSet {
  const text = (): string => {
    const lines: string[] = [];
    for (let n = 1 + Math.floor(random() * 5); n > 0; n -= 1)
      lines.push(lineOf(random));
    return `${lines.join(random() < 0.1 ? "\r\n" : "\n")}\n`;
  };
  const files: Record<string, string> = { [`${name}/.gitignore`]: text() };
  if (random() < 0.5) files[`${name}/sub/.gitignore`] = text();
  const paths = new Map<string, boolean>();
  for (let n = 0; n < pathCount; n += 1) {
    const parts: string[] = [];
    for (let depth = Math.floor(random() * 3); depth > 0; depth -= 1)
      parts.push(pick(random, DIRECTORY_NAMES));
    const directory = random() < 0.4;
    parts.push(pick(random, directory ? DIRECTORY_NAMES : FILE_NAMES));
    paths.set(`${name}/${parts.join("/")}`, directory);
  }
  return {
    files,
    paths: [...paths].map(([path, directory]) => ({ path, directory })),
  };
}

export interface Comparison {
  readonly checks: number;
  /** One description for every path the matcher and git answered differently. */
  readonly mismatches: readonly string[];
}

/** Writes the sets' rule files, commits them, and then makes the paths they are asked about. */
function build(repository: string, all: readonly RuleSet[]): void {
  for (const one of all)
    for (const [path, text] of Object.entries(one.files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), text);
    }
  git(repository, ["add", "-A", "-f"]);
  git(repository, ["commit", "-q", "-m", "rules"]);
  for (const one of all)
    for (const { path, directory } of one.paths) {
      const at = join(repository, path);
      mkdirSync(directory ? at : dirname(at), { recursive: true });
      if (!directory) writeFileSync(at, "x");
    }
}

/** Where the matcher and git part ways over one set's paths. */
async function differences(
  repository: string,
  ignore: GitIgnore,
  one: RuleSet,
): Promise<string[]> {
  const real = gitIgnores(
    repository,
    one.paths.map(({ path }) => path),
  );
  const found: string[] = [];
  for (const { path, directory } of one.paths) {
    const answer = await ignore.check(path, directory);
    if (!answer.ok) {
      found.push(`${JSON.stringify(path)}: ${answer.problem}`);
      continue;
    }
    const ours = answer.ignored;
    if (ours !== real.has(path))
      found.push(
        `${JSON.stringify(path)}${directory ? "/" : ""}: matcher ${ours}, git ${real.has(path)} with ${JSON.stringify(one.files)}`,
      );
  }
  return found;
}

/** Compares the module with git over `sets` random rule sets, `pathCount` paths each. */
export async function compareWithGit(
  seed: number,
  sets: number,
  pathCount = 40,
): Promise<Comparison> {
  const random = generator(seed);
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-fuzz-")));
  try {
    const repository = join(scratch, "work");
    git(scratch, ["init", "-q", repository]);
    git(repository, ["config", "user.email", "jig@example"]);
    git(repository, ["config", "user.name", "Jig"]);
    const all = Array.from({ length: sets }, (_, index) =>
      ruleSetOf(random, `s${index}`, pathCount),
    );
    build(repository, all);
    const ignore = gitIgnore({
      objects: new GitObjects(join(repository, ".git")),
      files: committedFiles(repository),
      commonDir: join(repository, ".git"),
    });
    const mismatches: string[] = [];
    for (const one of all)
      mismatches.push(...(await differences(repository, ignore, one)));
    return {
      checks: all.reduce((total, one) => total + one.paths.length, 0),
      mismatches,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
