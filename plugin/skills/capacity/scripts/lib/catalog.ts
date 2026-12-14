/**
 * The plan catalog the simulator reads: the shipped defaults
 * (`catalog/plans.yaml` beside this skill) and a machine's own file, which
 * replaces a plan or a trap with the same id, adds new ones, and names the
 * plan each dispatch account is on. Every field is checked before the
 * catalog reaches the page: a price is a number or `null`, a source's
 * address is `https://`, a text is one plain line, a trap's pattern
 * compiles, no id is used twice, and every plan an account or a trap names is
 * in the merged catalog. A file that does not pass is refused, naming the
 * file and the field.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../../shared/outcome.ts";
import { load } from "../../../../shared/vendor/js-yaml.mjs";
import type {
  Catalog,
  CatalogPlan,
  CatalogSource,
  CatalogTrap,
  SimTier,
  TokenPrices,
} from "./simulate.ts";

/** The shipped catalog. */
export const SHIPPED_CATALOG = join(
  import.meta.dir,
  "..",
  "..",
  "catalog",
  "plans.yaml",
);

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._@+:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const URL_SHAPE =
  /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?$/;
/** One plain line: no control character, at most 400 characters. */
const TEXT = /^\P{Cc}{1,400}$/u;
const TIERS: readonly SimTier[] = ["frontier", "mid", "mechanical"];

type Value = Record<string, unknown>;

/** The first field of a catalog file that does not have the catalog's shape; it travels as a throw only to `parseCatalog`'s catch. */
class Refused extends JigError<"invalid-catalog"> {
  readonly at: string;
  constructor(at: string) {
    super(
      "invalid-catalog",
      `${at} is missing or does not have the catalog's shape`,
    );
    this.at = at;
  }
}

function refuse(at: string): never {
  throw new Refused(at);
}

function obj(value: unknown, at: string): Value {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Value)
    : refuse(at);
}

function list(value: unknown, at: string): unknown[] {
  return Array.isArray(value) ? value : refuse(at);
}

function text(value: unknown, shape: RegExp, at: string): string {
  return typeof value === "string" && shape.test(value) ? value : refuse(at);
}

function amount(value: unknown, at: string): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : refuse(at);
}

function source(value: unknown, at: string): CatalogSource {
  const s = obj(value, at);
  return {
    url: text(s.url, URL_SHAPE, `${at}.url`),
    readOn: text(s.read_on, DAY, `${at}.read_on`),
  };
}

function sourceOrNull(value: unknown, at: string): CatalogSource | null {
  return value === null || value === undefined ? null : source(value, at);
}

function tokenPrices(value: unknown, at: string): TokenPrices | null {
  if (value === null || value === undefined) return null;
  const p = obj(value, at);
  return {
    uncached: amount(p.uncached, `${at}.uncached`),
    cacheWrite: amount(p.cache_write, `${at}.cache_write`),
    cacheRead: amount(p.cache_read, `${at}.cache_read`),
    output: amount(p.output, `${at}.output`),
    currency: text(p.currency, CURRENCY, `${at}.currency`),
    source: source(p.source, `${at}.source`),
  };
}

function plan(value: unknown, at: string): CatalogPlan {
  const p = obj(value, at);
  const billing =
    p.billing === "flat" || p.billing === "per-token"
      ? p.billing
      : refuse(`${at}.billing`);
  const price = obj(p.price, `${at}.price`);
  const allowance =
    p.allowance === null || p.allowance === undefined
      ? null
      : obj(p.allowance, `${at}.allowance`);
  const seat = amount(p.seat_limit_per_person, `${at}.seat_limit_per_person`);
  const planned: CatalogPlan = {
    id: text(p.id, ID, `${at}.id`),
    vendor: text(p.vendor, TEXT, `${at}.vendor`),
    name: text(p.name, TEXT, `${at}.name`),
    billing,
    price: {
      amount: amount(price.amount, `${at}.price.amount`),
      currency: text(price.currency, CURRENCY, `${at}.price.currency`),
      source: sourceOrNull(price.source, `${at}.price.source`),
    },
    tokenPrices: tokenPrices(p.token_prices, `${at}.token_prices`),
    tiers: list(p.tiers, `${at}.tiers`).map((t, i) =>
      TIERS.includes(t as SimTier)
        ? (t as SimTier)
        : refuse(`${at}.tiers[${i}]`),
    ),
    weeklyTokens: amount(p.weekly_tokens, `${at}.weekly_tokens`),
    seatLimitPerPerson: seat === null ? null : Math.floor(seat),
    allowance:
      allowance === null
        ? null
        : {
            text: text(allowance.text, TEXT, `${at}.allowance.text`),
            source: source(allowance.source, `${at}.allowance.source`),
          },
    constraints: list(p.constraints ?? [], `${at}.constraints`).map((c, i) => {
      const constraint = obj(c, `${at}.constraints[${i}]`);
      return {
        text: text(constraint.text, TEXT, `${at}.constraints[${i}].text`),
        source: source(constraint.source, `${at}.constraints[${i}].source`),
        appliesAbove:
          amount(
            constraint.applies_above,
            `${at}.constraints[${i}].applies_above`,
          ) ?? 0,
      };
    }),
  };
  if (planned.billing === "per-token" && planned.tokenPrices === null)
    refuse(`${at}.token_prices`);
  if (planned.price.amount !== null && planned.price.source === null)
    refuse(`${at}.price.source`);
  return planned;
}

function trap(value: unknown, at: string): CatalogTrap {
  const t = obj(value, at);
  const model = text(t.model, TEXT, `${at}.model`);
  try {
    new RegExp(model, "i");
  } catch {
    refuse(`${at}.model`);
  }
  return {
    id: text(t.id, ID, `${at}.id`),
    model,
    plans: list(t.plans, `${at}.plans`).map((p, i) =>
      text(p, ID, `${at}.plans[${i}]`),
    ),
    text: text(t.text, TEXT, `${at}.text`),
    sources: list(t.sources, `${at}.sources`).map((s, i) =>
      source(s, `${at}.sources[${i}]`),
    ),
  };
}

/** A machine's catalog file, which may replace the shipped one whole. */
type ReadCatalog = Catalog & { replaceDefaults: boolean };

/** Refuses the second entry of an id. */
function unique(entries: readonly { id: string }[], at: string): void {
  const seen = new Set<string>();
  entries.forEach(({ id }, i) => {
    if (seen.has(id)) refuse(`${at}[${i}].id`);
    seen.add(id);
  });
}

/** The first account or trap that names a plan the catalog does not have; `null` when none. */
function dangling(catalog: Catalog): string | null {
  const plans = new Set(catalog.plans.map((p) => p.id));
  for (const [name, id] of Object.entries(catalog.accounts))
    if (!plans.has(id)) return `accounts.${name}`;
  const trap = catalog.traps.find((t) => t.plans.some((id) => !plans.has(id)));
  return trap === undefined ? null : `the plans of trap ${trap.id}`;
}

/** A catalog file's content as a catalog; refuses the first field that does not pass. */
function catalogOf(value: unknown): ReadCatalog {
  const c = obj(value, "the file");
  if (c.version !== 1) refuse("version");
  const replace = c.replace_defaults ?? false;
  if (typeof replace !== "boolean") refuse("replace_defaults");
  const accounts: Record<string, string> = {};
  for (const [name, planId] of Object.entries(
    obj(c.accounts ?? {}, "accounts"),
  ))
    accounts[text(name, ACCOUNT, `accounts.${name}`)] = text(
      planId,
      ID,
      `accounts.${name}`,
    );
  const plans = list(c.plans ?? [], "plans").map((p, i) =>
    plan(p, `plans[${i}]`),
  );
  const traps = list(c.traps ?? [], "traps").map((t, i) =>
    trap(t, `traps[${i}]`),
  );
  unique(plans, "plans");
  unique(traps, "traps");
  return {
    version: 1,
    plans,
    traps,
    accounts,
    replaceDefaults: replace,
  };
}

/** The catalog in the YAML text `content`, read from `path`; or why it is refused. */
export function parseCatalog(
  content: string,
  path: string,
): Outcome<ReadCatalog, "invalid-catalog"> {
  const parsed = attempt(
    "invalid-catalog",
    `${path} does not read as YAML`,
    () => load(content),
  );
  if (!parsed.ok) return parsed;
  try {
    return ok(catalogOf(parsed.value));
  } catch (error) {
    if (error instanceof Refused)
      return failed("invalid-catalog", `${path}: ${error.message}`, error);
    throw error;
  }
}

/** `defaults` with `override`'s plans and traps replacing those of the same id, and its accounts added. */
export function mergeCatalogs(defaults: Catalog, override: Catalog): Catalog {
  const byId = <T extends { id: string }>(base: T[], over: T[]) => {
    const ids = new Set(over.map((x) => x.id));
    return [...base.filter((x) => !ids.has(x.id)), ...over];
  };
  return {
    version: 1,
    plans: byId(defaults.plans, override.plans),
    traps: byId(defaults.traps, override.traps),
    accounts: { ...defaults.accounts, ...override.accounts },
  };
}

function readCatalog(path: string): Outcome<ReadCatalog, "invalid-catalog"> {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    return failed(
      "invalid-catalog",
      `${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseCatalog(content, path);
}

/** The shipped catalog with `overridePath`'s file over it: when that file exists, or, `required`, a refusal when it does not. */
export function loadCatalog(
  overridePath: string | null,
  options: { required?: boolean; shipped?: string } = {},
): Outcome<Catalog, "invalid-catalog"> {
  const defaults = readCatalog(options.shipped ?? SHIPPED_CATALOG);
  if (!defaults.ok || overridePath === null) return defaults;
  // The machine's default file is optional; a file named explicitly is not.
  if (!existsSync(overridePath))
    return options.required === true
      ? failed("invalid-catalog", `${overridePath} does not exist`)
      : defaults;
  const override = readCatalog(overridePath);
  if (!override.ok) return override;
  const catalog = override.value.replaceDefaults
    ? override.value
    : mergeCatalogs(defaults.value, override.value);
  const missing = dangling(catalog);
  return missing === null
    ? ok(catalog)
    : failed(
        "invalid-catalog",
        `${overridePath}: ${missing} names a plan the catalog does not have`,
      );
}
