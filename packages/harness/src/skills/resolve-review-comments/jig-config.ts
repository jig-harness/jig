#!/usr/bin/env bun
/**
 * Print the Jig configuration as the skills see it: every field set in any
 * layer, its merged value, and the layer that set it.
 *
 * Usage: bun jig-config.ts [<field>] [--json]
 *   <field>  a dotted field (`review.bots`) or section (`review`); default all.
 *            A key holding a dot is quoted: `do_item.agents.labels."node.js"`
 *   --json   one object keyed by field: `{ value, layer, source }`
 *
 *   Run from inside the repository (any directory of it). `JIG_CONSUMER_ROOT`,
 *   `JIG_OVERLAY` and `JIG_HOME` move the repository, its file and the user
 *   layer, as they do for every skill.
 *
 * Output: the layers read, then one `field = value  (source)` line per field.
 * A list is one field; a mapping is opened into its fields. Field names are
 * written as `formatField` writes them, so a key holding a dot stays one key.
 *
 * Exit codes: 0 printed; 1 a layer could not be read (the reason on stderr);
 * 2 usage, or the field is set in no layer.
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";
import {
  formatField,
  isMapping,
  type LayeredConfig,
  layerOf,
  parseField,
  sourceOf,
  valueAt,
} from "../../../../../plugin/shared/config-layers.ts";
import {
  consumerRoot,
  layeredConfig,
} from "../../../../../plugin/shared/consumer.ts";
import { offHoursConfig } from "../../../../../plugin/shared/autonomy.ts";

const USAGE = "usage: jig-config.ts [<field>] [--json]";

/** Every leaf field under `prefix`, as path segments. */
export function leafFields(value: unknown, prefix: string[]): string[][] {
  if (
    !isMapping(value) ||
    (prefix.length > 0 && Object.keys(value).length === 0)
  )
    return prefix.length === 0 ? [] : [prefix];
  return Object.entries(value).flatMap(([key, inner]) =>
    leafFields(inner, [...prefix, key]),
  );
}

export interface FieldReport {
  value: unknown;
  layer: string;
  source: string;
}

/**
 * The off-hours fields, the one section the configuration reads in personal
 * precedence order: the user's settings over the repository's, the
 * environment over both (`offHoursConfig`). The report shows those fields
 * the same way, so an inspection names the settings that apply.
 */
const OFF_HOURS = ["autonomy", "off_hours"];

/** Whether `path` is at or under `prefix`. */
function under(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.every((key, index) => path[index] === key);
}

/** The report for every field at or under `field` (all when empty). */
export function report(
  config: LayeredConfig,
  field = "",
): Record<string, FieldReport> {
  const personal = offHoursConfig(config);
  const prefix = field === "" ? [] : parseField(field);
  const leaves = leafFields(valueAt(config.values, prefix), prefix).filter(
    (leaf) => !under(leaf, OFF_HOURS),
  );
  // The off-hours subtree, enumerated from the personally ordered layers: a
  // mapping inherits either field from a lower layer, and a section a higher
  // layer nulls is that layer's one null leaf, not the lower layer's fields.
  // A subtree no layer sets at all, not even a null that clears it, stays
  // out of the report.
  const at = under(prefix, OFF_HOURS)
    ? prefix
    : under(OFF_HOURS, prefix)
      ? OFF_HOURS
      : undefined;
  if (
    at !== undefined &&
    (valueAt(personal.values, at) !== undefined ||
      layerOf(personal, at) !== undefined)
  )
    leaves.push(...leafFields(valueAt(personal.values, at), at));
  const out: Record<string, FieldReport> = {};
  for (const leaf of leaves) {
    const read = under(leaf, OFF_HOURS) ? personal : config;
    out[formatField(leaf)] = {
      value: valueAt(read.values, leaf),
      layer: layerOf(read, leaf)?.name ?? "default",
      source: sourceOf(read, leaf),
    };
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const rest = argv.filter((arg) => arg !== "--json");
  if (rest.length > 1 || rest.some((arg) => arg.startsWith("-")))
    fail(2, USAGE);
  const field = rest[0] ?? "";
  let config: LayeredConfig;
  try {
    config = layeredConfig();
  } catch (err) {
    fail(1, `jig-config: ${err instanceof Error ? err.message : err}`);
  }
  let set: boolean;
  try {
    set = field === "" || valueAt(config.values, field) !== undefined;
  } catch (err) {
    fail(2, `jig-config: ${err instanceof Error ? err.message : err}`);
  }
  if (!set) fail(2, `jig-config: ${field} is not set in any layer`);
  const fields = report(config, field);
  if (json) {
    console.log(formatJson(fields));
    return 0;
  }
  console.log(`repository: ${consumerRoot()}`);
  for (const layer of config.layers)
    console.log(`layer ${layer.name}: ${layer.source}`);
  if (!config.hasRepository)
    console.log(`(no repository file: ${config.repositoryPath})`);
  for (const [name, entry] of Object.entries(fields))
    console.log(`${name} = ${JSON.stringify(entry.value)}  (${entry.source})`);
  return 0;
}

if (import.meta.main) runMain("jig-config", () => main(process.argv.slice(2)));
