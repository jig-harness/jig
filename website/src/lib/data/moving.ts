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

/** What is merged for the hub but switched off there; the page leaves it out until it is on. */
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

/** The newest first; empty when no readable note came in the last days. */
export function newThings(root: string): NewThing[] {
  const since =
    Number(git(root, ["log", "-1", "--format=%ct"])) - DAYS * 86_400;
  requireHistory(root, since);
  const log = git(root, [
    "log",
    "--no-renames",
    "--name-status",
    "--format=@%H %cs",
    `--since=${since}`,
  ]);
  // Newest first, so a note's last text and its end are known at its start.
  const texts = new Map<string, string>();
  const ends = new Map<string, "released" | "withdrawn">();
  return log
    .split(/^@/m)
    .slice(1)
    .flatMap((block) => {
      const [head = "", ...lines] = block.split("\n");
      const [commit = "", date = ""] = head.split(" ");
      const files = lines.filter(Boolean).map((l) => l.split("\t"));
      const paths = files.map(([, path = ""]) => path);
      const things: NewThing[] = [];
      for (const [kind, path = ""] of files) {
        if (!/^changes\/(?!README).+\.md$/.test(path)) continue;
        if (kind === "D") {
          const end = paths.includes("CHANGELOG.md") ? "released" : "withdrawn";
          ends.set(path, end);
          texts.delete(path);
          continue;
        }
        if (!texts.has(path)) texts.set(path, commit);
        if (kind !== "A") continue;
        const at = texts.get(path);
        const end = ends.get(path);
        texts.delete(path);
        ends.delete(path);
        if (end === "withdrawn") continue;
        const note = git(root, ["show", `${at}:${path}`]);
        const forTheHub = paths.some(
          (p) => PACKAGES.test(p) && !PLUGIN.test(p),
        );
        if (forTheHub && OFF_ON_THE_HUB.test(note)) continue;
        for (const text of readable(note)) {
          const part = partOf(text, paths);
          // A skill's note that a release has taken stands in that release.
          if (!part || (part === "skills" && end === "released")) continue;
          const href = `${REPO_URL}/blob/${at}/${path}`;
          things.push({ date, part, text, href });
        }
      }
      return things;
    });
}
