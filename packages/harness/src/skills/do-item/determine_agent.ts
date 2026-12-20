/**
 * Decide which agent(s) implement an issue, and which scouts gather context
 * first, from the issue's labels and title.
 *
 * The routing is the consumer's, read from `.config/jig.yaml`:
 *
 *   do_item:
 *     agents:
 *       default: <agent>              # nothing matched; default general-purpose
 *       integrator: <agent>           # more than two agents; default `default`
 *       catalog: {<catalog agent>: <agent>}     # change-area `agent:` value → agent
 *       codearea_areas: {<label>: <area key>}   # label → change-area key
 *       labels: {<label>: <agent>}              # label → agent
 *       title_keywords: {<word>: <agent>}       # optional title heuristics
 *     scouts: {<agent>: [<scout>, ...]}         # agent → pre-flight scouts
 *     guidance: [{labels, paths, skills, notes}] # implementation guidance
 *   drive:
 *     change_areas_catalog: <path>    # change-area catalog (YAML with `areas:`)
 *
 * Lookup order:
 *   1. a label's change area (`codearea_areas`), whose catalog `agent` value
 *      maps through `catalog`;
 *   2. `labels`, for labels the catalog did not answer;
 *   3. `title_keywords`, matched case-insensitively in the title;
 *   4. `default`.
 * More than two agents → `integrator` coordinates.
 *
 * It also prints the implementation guidance (`shared/pickup/guidance.ts`): the
 * skills and notes of the matching `do_item.guidance` entries and of the
 * areas the item reaches, and the guidance skills nothing installed
 * answers (`missing_skills`), and the review gates (`shared/pickup/gates.ts`): the
 * `do_item.gates` entries the item meets, and those only its paths could.
 * `--paths <file>` names the files the change plans to touch, one per line,
 * so path entries, gates and areas match on them. Every field is matched by
 * the shared rule matcher (`shared/rule-matcher.ts`).
 *
 * Type: Discovery
 * Input: JSON with the issue's `labels` and `title` (from get_issue.ts)
 * Output: JSON with the agent recommendation, scouts, guidance and gates
 *
 * Usage:
 *     jig skill do-item determine_agent <issue-json-file>
 *     jig skill do-item get_issue <issue-key> | jig skill do-item determine_agent -
 *     jig skill do-item determine_agent - --catalog /path/to/catalog.yaml
 *     jig skill do-item determine_agent issue.json --paths planned-paths.txt
 *
 * The catalog is read through the plugin's one change-area catalog reader
 * (drive-pr's `change-areas-catalog.ts`).
 */

import { pluginSkills } from "../plugin-skills.ts";
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { readFileSync } from "node:fs";
import {
  consumerRoot,
  readOverlay,
  withSource,
} from "../../../../../plugin/shared/consumer.ts";
import {
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import {
  missingSkills,
  type SkillSearch,
  skillSearch,
} from "../../../../../plugin/shared/skill-resolve.ts";
import {
  type AgentRouting,
  agentOfLabel,
  areaOfLabel,
  catalogPathFromOverlay,
  parseAgentRouting,
  TITLE_KEYWORDS,
} from "../../../../../plugin/shared/pickup/agent-routing.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import {
  type Guidance,
  matchedAreas,
  resolveGuidance,
} from "../../../../../plugin/shared/pickup/guidance.ts";
import { resolveGates } from "../../../../../plugin/shared/pickup/gates.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { lookup } from "../../../../../plugin/shared/rule-matcher.ts";

/**
 * A lookup keyed by external input (a label, a catalog `agent` value),
 * resolved against own properties only: a plain object inherits
 * `Object.prototype`, so `table["constructor"]` would otherwise return a
 * function and push it into the agent list.
 */
function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Load a catalog. When it is unavailable or not valid, `catalog` is `null` and
 * `error` says why: routing then falls back to the labels.
 */
export function loadCatalog(
  path: string,
):
  | { catalog: ChangeAreaCatalog; error: null }
  | { catalog: null; error: string } {
  try {
    return { catalog: loadCatalogFile(path), error: null };
  } catch (err) {
    return {
      catalog: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * The catalog's `agent` for every label with a change area. Returns the agents
 * and the labels they came from as one answer: a label counts as resolved only
 * if it yielded an agent, so an unknown catalog value never suppresses the
 * label's own mapping.
 */
function catalogAgentsFromLabels(
  labels: string[],
  catalog: ChangeAreaCatalog | null,
  routing: AgentRouting,
): { agentTypes: string[]; resolvedLabels: Set<string> } {
  const agentTypes: string[] = [];
  const resolvedLabels = new Set<string>();
  if (catalog === null) return { agentTypes, resolvedLabels };
  const hits: Array<[string, string, string]> = [];
  for (const label of labels) {
    const labelLower = label.toLowerCase();
    const areaKey = areaOfLabel(routing, label);
    if (areaKey === undefined) continue;
    const catalogAgent = catalog.get(areaKey)?.fields.agent;
    if (typeof catalogAgent === "string" && catalogAgent !== "")
      hits.push([areaKey, catalogAgent, labelLower]);
  }
  // Ordered by area key, so the primary preference on a tie is stable.
  hits.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [, catalogAgent, labelLower] of hits) {
    const type = own(routing.catalog, catalogAgent.toLowerCase());
    if (type === undefined) continue;
    resolvedLabels.add(labelLower);
    if (!agentTypes.includes(type)) agentTypes.push(type);
  }
  return { agentTypes, resolvedLabels };
}

/** Decide the agents and scouts for an issue. */
export function determineAgents(
  labels: string[],
  title: string,
  catalog: ChangeAreaCatalog | null,
  routing: AgentRouting,
): Record<string, unknown> {
  const agents = new Set<string>();
  const scouts = new Set<string>();
  const addAgent = (agent: string) => {
    agents.add(agent);
    for (const scout of own(routing.scouts, agent) ?? []) scouts.add(scout);
  };

  const { agentTypes: catalogAgents, resolvedLabels } = catalogAgentsFromLabels(
    labels,
    catalog,
    routing,
  );
  for (const a of catalogAgents) addAgent(a);
  const catalogSource = catalogAgents[0] ?? null;

  for (const label of labels) {
    const labelLower = label.toLowerCase();
    if (resolvedLabels.has(labelLower)) continue;
    const agent = agentOfLabel(routing, label);
    if (agent !== undefined) addAgent(agent);
  }

  for (const { result } of lookup(TITLE_KEYWORDS, routing.titleKeywords, {
    title,
  }))
    if (!agents.has(result)) addAgent(result);

  if (agents.size === 0) addAgent(routing.default);

  const agentsList = [...agents];
  let primaryAgent: string;
  let coordinationNeeded: boolean;
  if (agentsList.length > 2) {
    primaryAgent = routing.integrator;
    coordinationNeeded = true;
  } else if (agentsList.length === 2) {
    primaryAgent =
      catalogSource !== null && agentsList.includes(catalogSource)
        ? catalogSource
        : (agentsList[0] as string);
    coordinationNeeded = true;
  } else {
    primaryAgent = agentsList[0] as string;
    coordinationNeeded = false;
  }

  const result: Record<string, unknown> = {
    primary_agent: primaryAgent,
    all_agents: agentsList,
    scouts: [...scouts],
    coordination_needed: coordinationNeeded,
    labels_matched: labels.filter(
      (l) => agentOfLabel(routing, l) !== undefined,
    ),
    recommendation: `Task tool with subagent_type: "${primaryAgent}"`,
  };
  if (catalogSource !== null) result.catalog_source = catalogSource;
  return result;
}

/**
 * The guidance for an issue, as printed: the matched skills and notes, the
 * sources they came from, the path-conditional entries, and the guidance
 * skills that resolve to nothing installed.
 */
export function guidanceFor(
  labels: string[],
  paths: string[] | null,
  catalog: ChangeAreaCatalog | null,
  routing: AgentRouting,
  search: SkillSearch,
): Record<string, unknown> {
  const areas =
    catalog === null
      ? []
      : matchedAreas(
          labels,
          (label) => areaOfLabel(routing, label),
          catalog,
          paths,
        );
  const g: Guidance = resolveGuidance(
    routing.guidance,
    labels,
    paths,
    areas,
    catalog,
  );
  return {
    skills: g.skills,
    notes: g.notes,
    sources: g.sources,
    by_path: g.byPath,
    missing_skills: missingSkills(
      [...g.skills, ...g.byPath.flatMap((b) => b.skills)],
      search,
    ),
  };
}

/** The guidance for the CLI, each skill nothing installed answers named on stderr. */
function reportedGuidance(
  labels: string[],
  paths: string[] | null,
  catalog: ChangeAreaCatalog | null,
  routing: AgentRouting,
): Record<string, unknown> {
  const guidance = guidanceFor(
    labels,
    paths,
    catalog,
    routing,
    skillSearch(consumerRoot(), process.env, pluginSkills()),
  );
  for (const name of guidance.missing_skills as string[])
    console.error(
      `Guidance skill not installed: ${name} (nothing installed answers it; name it in the status message)`,
    );
  return guidance;
}

/** The review gates for the CLI: those the item's labels meet, and those only its paths could. */
function reportedGates(
  labels: string[],
  paths: string[] | null,
  routing: AgentRouting,
): Record<string, unknown> {
  const gates = resolveGates(routing.gates, labels, paths);
  return { applied: gates.applied, by_path: gates.byPath };
}

/** Add the guidance and the gates to the result, both matched on the planned paths `--paths` names. */
function attachPathMatches(
  result: Record<string, unknown>,
  pathsFile: string | undefined,
  item: {
    labels: string[];
    catalog: ChangeAreaCatalog | null;
    routing: AgentRouting;
  },
): void {
  const paths = readPlannedPaths(pathsFile ?? null);
  result.guidance = reportedGuidance(
    item.labels,
    paths,
    item.catalog,
    item.routing,
  );
  result.gates = reportedGates(item.labels, paths, item.routing);
}

/** The planned paths `--paths` names, one per line; `null` without it. */
function readPlannedPaths(file: string | null): string[] | null {
  if (file === null) return null;
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^\.\//, ""))
    .filter((l) => l !== "");
}

async function readAllStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

/**
 * The consumer's routing and catalog path, an error naming the layer that
 * set the field.
 */
function readRouting(catalogArg: string | null): {
  routing: AgentRouting;
  catalogPath: string | null;
} {
  const overlay = readOverlay();
  try {
    return {
      routing: parseAgentRouting(overlay),
      catalogPath: catalogArg ?? catalogPathFromOverlay(overlay),
    };
  } catch (e) {
    throw withSource(overlay, ["do_item", "do_issue", "drive"], e);
  }
}

/**
 * The configured catalog, or `null`. A configured catalog that cannot be read
 * is reported even without --verbose: routing by labels alone is otherwise
 * silent.
 */
function configuredCatalog(
  catalogPath: string | null,
  verbose: boolean,
): ChangeAreaCatalog | null {
  if (catalogPath === null) {
    if (verbose)
      console.error("Catalog not configured (drive.change_areas_catalog)");
    return null;
  }
  const { catalog, error } = loadCatalog(catalogPath);
  if (error !== null)
    console.error(`Catalog unavailable, routing by labels only: ${error}`);
  else if (verbose) console.error(`Catalog loaded: ${catalogPath}`);
  return catalog;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: ["verbose"],
    values: ["catalog", "paths"],
    // A bare invocation reads stdin.
    defaultPositional: "-",
    usage:
      "usage: jig skill do-item determine_agent [issue-json-file|-] [--verbose] [--catalog PATH] [--paths FILE]",
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const verbose = parsed.args.flags.has("verbose");
  const catalogArg = parsed.args.values.get("catalog") ?? null;
  const input = parsed.args.positional;

  try {
    const text =
      input === "-" ? await readAllStdin() : readFileSync(input, "utf8");

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      console.error(
        `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
      );
      return 2;
    }

    // Valid JSON of the wrong shape is a usage error, not a crash.
    const shapeError = (what: string): number => {
      console.error(`Invalid input: ${what}`);
      return 2;
    };
    if (!isRecord(data)) return shapeError("expected a JSON object");
    const { labels: rawLabels, title: rawTitle } = data as {
      labels?: unknown;
      title?: unknown;
    };
    if (
      rawLabels !== undefined &&
      (!Array.isArray(rawLabels) ||
        rawLabels.some((l) => typeof l !== "string"))
    ) {
      return shapeError("`labels` must be an array of strings");
    }
    if (rawTitle !== undefined && typeof rawTitle !== "string") {
      return shapeError("`title` must be a string");
    }
    const labels = (rawLabels ?? []) as string[];
    const title = rawTitle ?? "";

    const { routing, catalogPath } = readRouting(catalogArg);
    if (verbose) {
      console.error(`Labels: ${JSON.stringify(labels)}`);
      console.error(`Title: ${title}`);
    }
    const catalog = configuredCatalog(catalogPath, verbose);

    const result = determineAgents(labels, title, catalog, routing);
    attachPathMatches(result, parsed.args.values.get("paths"), {
      labels,
      catalog,
      routing,
    });

    if (verbose) {
      console.error(`Primary agent: ${String(result.primary_agent)}`);
      console.error(`Scouts: ${JSON.stringify(result.scouts)}`);
      if ("catalog_source" in result) {
        console.error(`Catalog source: ${String(result.catalog_source)}`);
      }
    }

    console.log(formatJson(result));
    return 0;
  } catch (e) {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    if (verbose && e instanceof Error) console.error(e.stack);
    return 1;
  }
}
