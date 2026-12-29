/**
 * The simulator page: `simulator.html` with the report, the catalog and the
 * starting mix in its data block, and `simulate.ts` itself, transpiled, in
 * its script, so the page computes with the code the tests run.
 *
 * The data block is JSON read with `JSON.parse`, its `<`, `>`, `&` and line
 * separators escaped, so no value can close the block or open markup; the
 * page puts every value in as text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CapacitySnapshot } from "../../../../shared/capacity/snapshot.ts";
import { Defect } from "../../../../shared/outcome.ts";
import { type Catalog, startingMix } from "./simulate.ts";

const TEMPLATE = join(import.meta.dir, "..", "simulator.html");
const SIMULATE = join(import.meta.dir, "simulate.ts");
const DATA_PLACEHOLDER = "/*__CAPACITY_DATA__*/";
const CODE_PLACEHOLDER = "/*__SIMULATE__*/";

/** JSON safe inside a `<script type="application/json">` block. */
export function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** `simulate.ts` as a classic script's declarations: types removed, `export` dropped. */
export function simulatorCode(source = readFileSync(SIMULATE, "utf8")): string {
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const code = js.replace(/^export (?=(const|function|let|class) )/gm, "");
  if (/^[^\S\n]*(import|export)\b/m.test(code) || /<\/script/i.test(code))
    throw new Defect(
      "simulate.ts cannot be inlined: it imports, exports or closes a script",
    );
  return code;
}

/** Where `placeholder` is; a template without it exactly once is refused. */
function placeOf(template: string, placeholder: string): number {
  const at = template.indexOf(placeholder);
  if (at < 0 || template.indexOf(placeholder, at + 1) >= 0)
    throw new Defect(
      `the simulator template must hold ${placeholder} exactly once`,
    );
  return at;
}

/**
 * The template with each insert at its placeholder, found in the template
 * alone, so an insert may hold another's placeholder.
 */
function place(template: string, inserts: Record<string, string>): string {
  const places = Object.keys(inserts)
    .map((name) => ({ name, at: placeOf(template, name) }))
    .sort((a, b) => a.at - b.at);
  let page = "";
  let from = 0;
  for (const { name, at } of places) {
    // Slices rather than String#replace: an insert may hold `$&`-style tokens.
    page += template.slice(from, at) + inserts[name];
    from = at + name.length;
  }
  return page + template.slice(from);
}

/** The page for `snapshot` and `catalog`, budgets in `currency`. */
export function renderSimulator(
  snapshot: CapacitySnapshot,
  catalog: Catalog,
  currency = "USD",
  template = readFileSync(TEMPLATE, "utf8"),
): string {
  const data = {
    snapshot,
    catalog,
    mix: startingMix(snapshot, catalog),
    currency,
  };
  return place(template, {
    [DATA_PLACEHOLDER]: inlineJson(data),
    [CODE_PLACEHOLDER]: simulatorCode(),
  });
}
