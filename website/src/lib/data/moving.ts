/**
 * What changed in each part of Jig, from the change notes pull requests
 * bring. A note's date and part come from the commit that added it, so the
 * list goes on across releases, which delete the notes. A note reaches the
 * page when the first sentence of an entry under Added reads without code or
 * the names only Jig's own code uses.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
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
  /** The note as its commit brought it. */
  href: string;
}

/** How far back the page looks, from the commit it is built from. */
const DAYS = 14;
const LONGEST = 210;

/** Words of the code and the operator's guide; users read Jig, the hub and machine (ADR-0037). */
const INTERNAL =
  /`|\b(?:relay|dispatchers?|hosted|harness|publisher|runners?|breaker|fleet|viewer|lease|attempts?|receipts?|loop|registry|collector|bindings?|transport|GraphQL|schema)\b|\bM\d+\b|\.md\b/i;

/** What is merged for the hub but switched off there; the page leaves it out until it is on. */
const OFF_ON_THE_HUB = /\bJira\b/;

const FOLDERS: readonly [Part, RegExp][] = [
  ["dashboard", /^packages\/app\/src\//],
  ["hub", /^packages\/(?:hub|dispatcher|front|protocol|harness)\//],
  ["skills", /^plugin\//],
  ["guides", /^(?:modules|adoption|profiles|principles|docs)\//],
];
const TOOLS =
  /\b(?:Linear|Jira|GitHub Issues|Claude|Codex|OpenCode|Antigravity)\b/;
const HUB = /^packages\/(?:hub|dispatcher)\//;
const DASHBOARD =
  /\b(?:dashboard|Inbox|Health|Merge page)\b|\bWork (?:shows|details)\b|\b(?:in|from) Work\b|^(?:Work|Merge|Queue) /;

function partOf(text: string, files: readonly string[]): Part | undefined {
  if (TOOLS.test(text)) return "tools";
  if (DASHBOARD.test(text)) return "dashboard";
  const counted = FOLDERS.map(
    ([part, folder]) =>
      [
        part,
        files.filter((f) => folder.test(f) && !/test/.test(f)).length,
      ] as const,
  ).filter(([, n]) => n > 0);
  return counted.sort((a, b) => b[1] - a[1])[0]?.[0];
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
      (entry) => /^.*?[.!](?=\*{0,2}(?:\s|$))\*{0,2}/.exec(entry)?.[0] ?? entry,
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
    .filter((s) => s.length >= 40 && s.length <= LONGEST);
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
  return log
    .split(/^@/m)
    .slice(1)
    .flatMap((block) => {
      const [head = "", ...lines] = block.split("\n");
      const [commit = "", date = ""] = head.split(" ");
      const files = lines.filter(Boolean).map((l) => l.split("\t"));
      const paths = files.map(([, path = ""]) => path);
      const forTheHub = paths.some((path) => HUB.test(path));
      return files
        .filter(
          ([kind, path = ""]) =>
            kind === "A" && /^changes\/(?!README).+\.md$/.test(path),
        )
        .flatMap(([, path = ""]) => {
          const note = git(root, ["show", `${commit}:${path}`]);
          if (forTheHub && OFF_ON_THE_HUB.test(note)) return [];
          return readable(note).flatMap((text) => {
            const part = partOf(text, paths);
            // A skill's note that a release has taken stands in that release.
            if (!part || (part === "skills" && !existsSync(join(root, path))))
              return [];
            const href = `${REPO_URL}/blob/${commit}/${path}`;
            return [{ date, part, text, href }];
          });
        });
    });
}
