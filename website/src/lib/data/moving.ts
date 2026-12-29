/**
 * What changed in each part of Jig, from the change notes pull requests
 * bring. A note's date and part come from the commit that added it, its text
 * from the newest one that wrote it. A release deletes the notes it takes, and
 * they stay on the list; one deleted without a release is withdrawn. A note
 * reaches the page when the first sentence of an entry under Added reads
 * without code or the names only Jig's own code uses. changes/README.md tells
 * authors so.
 */
import { ChannelError, git } from "../../../../tools/plugin/artifact.ts";
import { plain } from "./modules.ts";
import { REPO_URL } from "../routes.ts";
import { sections } from "../source.ts";

export type Part = "dashboard" | "hub" | "tools" | "skills" | "guides";

export interface NewThing {
  /** The commit's day, `2026-12-29`. */
  date: string;
  part: Part;
  text: string;
  /** The note as the newest commit that wrote it has it. */
  href: string;
}

/** How far back the page looks, from the commit it is built from. */
export const DAYS = 14;
/** The length of a sentence the page shows, in characters. */
export const SHORTEST = 40;
export const LONGEST = 210;

/** Words of the code and the operator's guide; users read Jig, the hub and machine (ADR-0037). */
const INTERNAL =
  /`|\b(?:relay|dispatchers?|hosts?|hosted|harness|publisher|runners?|stations?|(?<!in )fronts?|breaker|fleet|viewer|lease|attempts?|receipts?|loop|registry|collector|bindings?|transport|GraphQL|schema)\b|\bM\d+\b|\.md\b/i;

/** What is merged for the hub but switched off there. The page leaves out the
 * whole note until it is on: its entries speak of the same feature, and not
 * each of them names it. */
const OFF_ON_THE_HUB = /\bJira\b/;

/** What the plugin carries: its folder, and the code its skills run. */
const PLUGIN = /^(?:plugin|packages\/harness\/src\/(?:skills|shared))\//;
/** No two hold the same file. Of two with as many files, the first counts. */
const FOLDERS: readonly [Part, RegExp][] = [
  ["dashboard", /^packages\/app\/src\//],
  [
    "hub",
    /^packages\/(?:hub|dispatcher|front|protocol|harness(?!\/src\/(?:skills|shared)\/))\//,
  ],
  ["skills", PLUGIN],
  ["guides", /^(?:modules|adoption|profiles|principles|docs)\//],
];
const TOOLS =
  /\b(?:Linear|Jira|GitHub Issues|Claude|Codex|OpenCode|Antigravity)\b/;
const PACKAGES = /^packages\//;
const DASHBOARD =
  /\b(?:dashboard|Inbox|Health|Merge page)\b|\bWork (?:shows|details)\b|\b(?:in|from) Work\b|^(?:Work|Merge|Queue) /;

/** By the folder most of its files lie in; the text only sorts what is the hub's. */
function partOf(text: string, files: readonly string[]): Part | undefined {
  const counted = FOLDERS.map(
    ([part, folder]) =>
      [
        part,
        files.filter((f) => folder.test(f) && !/test/.test(f)).length,
      ] as const,
  ).filter(([, n]) => n > 0);
  const part = counted.sort((a, b) => b[1] - a[1])[0]?.[0];
  if (part !== "hub" && part !== "dashboard") return part;
  if (TOOLS.test(text)) return "tools";
  return DASHBOARD.test(text) ? "dashboard" : part;
}

/** The first sentence of each entry under Added that a visitor can read. */
export function readable(note: string): string[] {
  const added = sections(note.replace(/^---\n.*?\n---\n/s, ""), 3).find(
    (s) => s.title === "Added",
  );
  return (added?.body ?? "")
    .split(/^- /m)
    .slice(1)
    .map((entry) => entry.replace(/\s+/g, " ").trim())
    .map(
      (entry) =>
        /^.*?(?<!\b(?:e\.g|i\.e|vs))[.!](?=\*{0,2}(?:\s|$))\*{0,2}/.exec(
          entry,
        )?.[0] ?? entry,
    )
    .filter(
      (s) =>
        !s.startsWith("**") && !INTERNAL.test(s.replace(/\]\([^)]*\)/g, "]")),
    )
    .map((s) =>
      plain(s)
        .replace(/\bHub\b/g, "hub")
        .replace(/^[a-z]/, (c) => c.toUpperCase()),
    )
    .filter((s) => s.length >= SHORTEST && s.length <= LONGEST);
}

/** A clone cut off inside the days the page covers names every older file as new. */
function requireHistory(root: string, since: number): void {
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "true")
    return;
  const cut = git(root, ["log", "--max-parents=0", "--format=%ct"])
    .trim()
    .split("\n");
  if (cut.some((at) => Number(at) > since))
    throw new ChannelError(
      `What's new reads the last ${DAYS} days of history, and this clone holds less. Run: git fetch --unshallow`,
    );
}

interface Commit {
  hash: string;
  date: string;
  /** What it did to each file, `A`, `M` or `D`, and the file. */
  files: (readonly [string, string])[];
}

/** The commits of the days the page covers, the newest first. */
function commitsSince(root: string, since: number): Commit[] {
  return git(root, [
    "log",
    "--no-renames",
    "--name-status",
    "--format=@%H %cs",
    `--since=${since}`,
  ])
    .split(/^@/m)
    .slice(1)
    .map((block) => {
      const [head = "", ...lines] = block.split("\n");
      const [hash = "", date = ""] = head.split(" ");
      const files = lines.filter(Boolean).map((line) => {
        const [kind = "", path = ""] = line.split("\t");
        return [kind, path] as const;
      });
      return { hash, date, files };
    });
}

interface Note {
  path: string;
  date: string;
  /** The files of the commit that added it. */
  beside: readonly string[];
  /** The newest commit that wrote it. */
  at: string;
  /** What deleted it, if anything did. */
  end?: "released" | "withdrawn";
}

/** The notes those commits added, each with what later ones did to it. */
function notesIn(commits: readonly Commit[]): Note[] {
  const later = new Map<string, Partial<Pick<Note, "at" | "end">>>();
  return commits.flatMap(({ hash, date, files }) => {
    const beside = files.map(([, path]) => path);
    const end = beside.includes("CHANGELOG.md") ? "released" : "withdrawn";
    return files.flatMap(([kind, path]) => {
      if (!/^changes\/(?!README).+\.md$/.test(path)) return [];
      const known =
        kind === "D" ? ({ end } as const) : { at: hash, ...later.get(path) };
      later.set(path, known);
      if (kind !== "A") return [];
      return [{ path, date, beside, at: hash, ...known }];
    });
  });
}

/** Whether a note speaks of what the hub has switched off. */
const isOff = (text: string, { beside }: Note) =>
  OFF_ON_THE_HUB.test(text) &&
  beside.some((path) => PACKAGES.test(path) && !PLUGIN.test(path));

/** The newest first; empty when no readable note came in the last days. */
export function newThings(root: string): NewThing[] {
  const since =
    Number(git(root, ["log", "-1", "--format=%ct"])) - DAYS * 86_400;
  requireHistory(root, since);
  return notesIn(commitsSince(root, since)).flatMap((note) => {
    const { path, date, beside, at, end } = note;
    if (end === "withdrawn") return [];
    const whole = git(root, ["show", `${at}:${path}`]);
    if (isOff(whole, note)) return [];
    const href = `${REPO_URL}/blob/${at}/${path}`;
    return readable(whole).flatMap((text) => {
      const part = partOf(text, beside);
      // A skill's note that a release has taken stands in that release.
      return !part || (part === "skills" && end === "released")
        ? []
        : [{ date, part, text, href }];
    });
  });
}
