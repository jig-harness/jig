// Kept code does not import the areas the hosted-hub program retires.
//
// The local skills (`do-item`, `drive-pr`, `followup`, `audit`), `gc`, `budget`
// and the delivery tooling are code the program keeps; the dispatcher, the hub,
// `send`, `ask`, `worker`, the dispatcher's notice channel and the root
// dashboard are code it deletes, one area at a time. While kept code imports a
// retiring area, deleting the area breaks the kept code. This check fails
// when a file outside the retiring areas imports one, unless the allow list
// names the edge and the item that removes it.
//
// The allow list (`retiring-boundary-allow.txt` beside this script) holds one
// edge per line, `<importing file> -> <imported file> #<item>`, under `#`
// lines giving the reason. A line with no item, an item that is not one of
// `REMOVING_ITEMS`, an edge that no longer exists, or an edge listed twice
// is itself a finding, so the list only shrinks. The dispatcher's area
// deletion removes this check with the list.
//
// The imports come from the shared import graph (`import-graph.ts`), which
// stops the check (exit 2) on a source file it cannot read rather than pass it
// unread.
//
// Exit 1 on a finding, 2 when it cannot check.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { readRegularFile } from "../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  type ReasonedEntry,
  reasonedEntries,
  reportFindings,
} from "../lib/findings.ts";
import { type Edge, messageOf, repositoryGraph } from "./import-graph.ts";

const RULE = "retiring-boundary";
const ALLOW_RULE = "retiring-boundary-allowlist";
export const ALLOW_FILE = "scripts/retiring-boundary-allow.txt";

/** The areas the program deletes: code outside them must not import them. */
export const RETIRING_AREAS = [
  "plugin/dispatch/",
  "plugin/chat/",
  "plugin/hub/",
  "plugin/send/",
  "plugin/ask/",
  "plugin/worker/",
  "dashboard/",
];

/** The items that remove an allowed edge, by the area or the untangle step they belong to. */
export const REMOVING_ITEMS = [
  "#3651",
  "#3652",
  "#3653",
  "#3654",
  "#3655",
  "#3656",
  "#3657",
];

/** Whether a repository path is inside a retiring area. */
export function isRetiring(path: string): boolean {
  return RETIRING_AREAS.some((area) => path.startsWith(area));
}

/** The edges of code outside the retiring areas into them. */
export function keptToRetiring(edges: readonly Edge[]): Edge[] {
  return edges.filter((e) => !isRetiring(e.from) && isRetiring(e.to));
}

/** One allowed edge and the item that removes it. */
interface Allowed {
  from: string;
  to: string;
  item: string;
  entry: ReasonedEntry;
}

const ALLOW_LINE = /^(.+?) -> (.+?)(?: (#\d+))?$/;

/** The allow list's lines as edges, with a finding for each that does not read. */
export function readAllowList(content: string): {
  allowed: Allowed[];
  problems: Finding[];
} {
  const allowed: Allowed[] = [];
  const problems: Finding[] = [];
  for (const entry of reasonedEntries(content)) {
    const at = { rule: ALLOW_RULE, file: ALLOW_FILE, line: entry.line };
    const match = ALLOW_LINE.exec(entry.text.trim());
    if (match === null) {
      problems.push({
        ...at,
        problem: `'${entry.text.trim()}' is not '<importing file> -> <imported file> #<item>'`,
        remedy: "write the entry in that form",
      });
      continue;
    }
    const [, from, to, item] = match as unknown as [
      string,
      string,
      string,
      string?,
    ];
    if (item === undefined || !REMOVING_ITEMS.includes(item)) {
      problems.push({
        ...at,
        problem: `${from} -> ${to} names ${item === undefined ? "no removing item" : `${item}, which removes no edge`}`,
        remedy: `end the entry with the item that removes the edge: ${REMOVING_ITEMS.join(", ")}`,
      });
      continue;
    }
    if (entry.reason.replace(/#\d+/g, "").replace(/[\s:;,.-]+/g, "") === "")
      problems.push({
        ...at,
        problem: `${from} -> ${to} is allowed without a reason`,
        remedy:
          "put a `#` line above the group saying why the edge remains and which work removes it",
      });
    allowed.push({ from, to, item, entry });
  }
  return { allowed, problems };
}

/** The findings for `kept` edges the allow list does not cover, and for entries that cover no edge. */
export function judge(kept: readonly Edge[], content: string): Finding[] {
  const { allowed, problems } = readAllowList(content);
  const findings: Finding[] = [...problems];
  const seen = new Set<string>();
  for (const a of allowed) {
    const key = `${a.from} -> ${a.to}`;
    const at = { rule: ALLOW_RULE, file: ALLOW_FILE, line: a.entry.line };
    if (seen.has(key))
      findings.push({
        ...at,
        problem: `${key} is listed twice`,
        remedy: "remove the repeated entry",
      });
    seen.add(key);
    if (!kept.some((e) => e.from === a.from && e.to === a.to))
      findings.push({
        ...at,
        problem: `${key} is not an import any more`,
        remedy: "remove the entry: the list only shrinks",
      });
  }
  const reported = new Set<string>();
  for (const edge of kept) {
    const key = `${edge.from} -> ${edge.to}`;
    if (seen.has(key) || reported.has(key)) continue;
    reported.add(key);
    findings.push({
      rule: RULE,
      file: edge.from,
      line: edge.line,
      problem: `imports ${edge.to}, which belongs to an area the hosted-hub program retires`,
      remedy:
        "move what this file needs into plugin/shared/ (or the skill's own scripts/lib/) and import it from there; an import that must remain until an area is deleted goes in scripts/retiring-boundary-allow.txt with the item that removes it",
    });
  }
  return findings;
}

/**
 * The files `roots` reach through imports, not following an edge for which
 * `skip` answers true, each with the file it was first reached from.
 */
export function closureOf(
  roots: readonly string[],
  edges: readonly Edge[],
  skip: (edge: Edge) => boolean = () => false,
): Map<string, string | null> {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const reached = new Map<string, string | null>(roots.map((r) => [r, null]));
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (isRetiring(file)) continue;
    for (const edge of outgoing.get(file) ?? []) {
      if (skip(edge) || reached.has(edge.to)) continue;
      reached.set(edge.to, file);
      queue.push(edge.to);
    }
  }
  return reached;
}

/** The chain of files from a root to `file`, root first. */
export function chainTo(
  reached: ReadonlyMap<string, string | null>,
  file: string,
): string[] {
  const chain = [file];
  for (
    let from = reached.get(file) ?? null;
    from !== null;
    from = reached.get(from) ?? null
  )
    chain.unshift(from);
  return chain;
}

export function checkRetiringBoundary(root = "."): number {
  if (!existsSync(join(root, ALLOW_FILE)))
    return couldNotCheck(RULE, `${ALLOW_FILE} is missing under ${root}`);
  let content: string;
  let edges: Edge[];
  try {
    content = readRegularFile(join(root, ALLOW_FILE));
    edges = repositoryGraph(root);
  } catch (error) {
    return couldNotCheck(RULE, messageOf(error));
  }
  const kept = keptToRetiring(edges);
  const findings = judge(kept, content);
  if (findings.length > 0) {
    reportFindings(findings);
    return 1;
  }
  const allowed = readAllowList(content).allowed.length;
  console.log(
    `${RULE}: OK — kept code imports a retiring area only through the ${allowed} allowed edges`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkRetiringBoundary(process.argv[2]));
