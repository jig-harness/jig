// Scope: the model profiles. The harness ships them in `catalog.yaml`, and an
// installation's own file replaces single fields and adds suppliers and
// models. A file is refused at the first field that does not have the shape,
// and every value keeps the layer it came from, its source and the day
// somebody read it. A profile informs a person. Nothing here picks a model
// (design/agent-routing.md § Model profiles).
import {
  familyOf,
  type M0Tier,
} from "../../../../plugin/shared/model-families.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import { load } from "../../../../plugin/shared/yaml.ts";
import { TOOL_IDS } from "../tools.ts";

/** Which file a value came from: the harness's own, or the installation's. */
export type Layer = "jig" | "installation";

/** Where a fact was read, and when. */
export interface Source {
  readonly url: string;
  readonly readOn: string;
}

export interface Fact {
  readonly value: string | number | boolean | readonly string[] | Price;
  readonly source: Source;
  readonly layer: Layer;
}

/** The list price per million tokens. */
export interface Price {
  readonly currency: string;
  readonly input: number;
  readonly output: number;
  readonly cache_read?: number;
  readonly cache_write?: number;
}

/** One public score, at the effort it was measured with where that is known. */
export interface Score {
  readonly name: string;
  readonly version: string;
  readonly value: number;
  readonly unit: string;
  readonly effort?: string;
  readonly source: Source;
  readonly layer: Layer;
}

export interface Supplier {
  readonly ids: readonly string[];
  readonly harnesses: readonly string[];
  readonly facts: Readonly<Record<string, Fact>>;
}

/** What the installation measured in its own work, for one stage. */
export interface Measurement {
  readonly stage: string;
  readonly effort?: string;
  readonly runs: number;
  readonly from: string;
  readonly to: string;
  /** The share of runs published at the first attempt, 0 to 1. */
  readonly first_go?: number;
  /** Medians per run. */
  readonly repair_rounds?: number;
  readonly minutes?: number;
  readonly cost_usd?: number;
}

export interface Family {
  readonly runtime: string;
  readonly alias: string;
}

export interface Profile {
  readonly name: string;
  readonly maker: string;
  readonly family?: Family;
  readonly facts: Readonly<Record<string, Fact>>;
  readonly scores: readonly Score[];
  readonly suppliers: Readonly<Record<string, Supplier>>;
  readonly measured: readonly Measurement[];
  /** The fields without a source of their own that the installation's file states, such as `name` or `suppliers.openai.ids`. */
  readonly installed: readonly string[];
}

export type Profiles = Readonly<Record<string, Profile>>;

/** A profile as one file states it: a later layer may leave anything out. */
type Partly = Partial<Profile>;

type Value = Record<string, unknown>;
type Read<T> = (value: unknown, at: string) => T;

const KEY = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** One plain line. */
const LINE = /^\P{Cc}{1,300}$/u;
const URL_SHAPE =
  /^https:\/\/[A-Za-z0-9.-]+\/[^\s"'<>]*$|^https:\/\/[A-Za-z0-9.-]+$/;
const CURRENCY = /^[A-Z]{3}$/;
const INPUTS = ["text", "image", "audio", "video", "document"];
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const STAGES = ["pickup", "repair", "followup", "review"];

/** The first field that does not have the shape. It travels as a throw only to `parseProfiles`. */
class Refused extends JigError<"invalid-profiles"> {
  constructor(at: string, expected: string) {
    super("invalid-profiles", `${at}: expected ${expected}`);
  }
}

function refuse(at: string, expected: string): never {
  throw new Refused(at, expected);
}

const matching =
  (shape: RegExp, expected: string): Read<string> =>
  (value, at) =>
    typeof value === "string" && shape.test(value)
      ? value
      : refuse(at, expected);

const line = matching(LINE, "one line of at most 300 characters");

const oneOf =
  (allowed: readonly string[]): Read<string> =>
  (value, at) =>
    allowed.find((each) => each === value) ??
    refuse(at, `one of ${allowed.join(", ")}`);

const listOf =
  <T>(read: Read<T>): Read<T[]> =>
  (value, at) =>
    Array.isArray(value) && value.length > 0
      ? value.map((each, index) => read(each, `${at}[${index}]`))
      : refuse(at, "a list with at least one entry");

const amount: Read<number> = (value, at) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : refuse(at, "a number that is not negative");

const count: Read<number> = (value, at) =>
  Number.isSafeInteger(value) && (value as number) > 0
    ? (value as number)
    : refuse(at, "a whole number above zero");

const share: Read<number> = (value, at) =>
  amount(value, at) <= 1 ? (value as number) : refuse(at, "a share, 0 to 1");

const flag: Read<boolean> = (value, at) =>
  typeof value === "boolean" ? value : refuse(at, "true or false");

/** An unquoted day, which the YAML parser gives as a moment and not as text. */
const isMoment = (value: unknown): value is { toISOString(): string } =>
  typeof value === "object" && value !== null && "toISOString" in value;

const day: Read<string> = (value, at) => {
  try {
    const text = isMoment(value) ? value.toISOString().slice(0, 10) : value;
    if (typeof text === "string" && text.length === 10)
      return Temporal.PlainDate.from(text).toString();
  } catch {
    // Not a day; refused below.
  }
  return refuse(at, "a day such as 2026-12-21");
};

function mapping(value: unknown, at: string): Value {
  return typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
    ? (value as Value)
    : refuse(at, "a mapping");
}

const under = (at: string, name: string) =>
  at === "" ? name : `${at}.${name}`;

/** `value`'s fields, each read by its reader; a field without one is refused. */
function fields<T extends object>(
  value: unknown,
  at: string,
  readers: { readonly [K in keyof T]-?: Read<NonNullable<T[K]>> },
  required: readonly (keyof T & string)[] = [],
): T {
  const given = mapping(value, at);
  const known = readers as Readonly<Record<string, Read<unknown>>>;
  for (const name of required)
    if (given[name] === undefined) refuse(under(at, name), "a value");
  return Object.fromEntries(
    Object.entries(given).map(([name, each]) => [
      name,
      Object.hasOwn(known, name)
        ? known[name]?.(each, under(at, name))
        : refuse(under(at, name), "no such field"),
    ]),
  ) as T;
}

/** Every entry of a mapping whose keys are names. */
function entries<T>(value: unknown, at: string, read: Read<T>) {
  return Object.fromEntries(
    Object.entries(mapping(value, at)).map(([name, each]) => [
      matching(KEY, "a name in lower case")(name, `${at}.${name}`),
      read(each, `${at}.${name}`),
    ]),
  );
}

const price: Read<Price> = (value, at) =>
  fields<Price>(
    value,
    at,
    {
      currency: matching(CURRENCY, "a currency such as USD"),
      input: amount,
      output: amount,
      cache_read: amount,
      cache_write: amount,
    },
    ["currency", "input", "output"],
  );

/** The facts of a model, and of a supplier's offer of it, with how each is read. */
const MODEL_FACTS: Readonly<Record<string, Read<Fact["value"]>>> = {
  context_tokens: count,
  output_tokens: count,
  inputs: listOf(oneOf(INPUTS)),
  tools: flag,
  efforts: listOf(oneOf(EFFORTS)),
  default_effort: oneOf(EFFORTS),
  effort_advice: line,
  tokens_per_second: count,
  strength: line,
  caution: line,
  suits: line,
  unsuited: line,
};
const SUPPLIER_FACTS: Readonly<Record<string, Read<Fact["value"]>>> = {
  price,
  plan: line,
};

type Sources = Readonly<Record<string, Source>>;

const source: Read<Source> = (value, at) => {
  const { url, read_on: readOn } = fields<{ url: string; read_on: string }>(
    value,
    at,
    { url: matching(URL_SHAPE, "an https address"), read_on: day },
    ["url", "read_on"],
  );
  return { url, readOn };
};

/** The source a fact names, which its own file states for the same model. */
const named =
  (sources: Sources): Read<Source> =>
  (value, at) =>
    (typeof value === "string" && Object.hasOwn(sources, value)
      ? sources[value]
      : undefined) ?? refuse(at, "the name of one of the model's sources");

const factOf =
  (read: Read<Fact["value"]>, sources: Sources, layer: Layer): Read<Fact> =>
  (value, at) => {
    const { value: said, from } = fields<{
      value: Fact["value"];
      from: Source;
    }>(value, at, { value: read, from: named(sources) }, ["value", "from"]);
    return { value: said, source: from, layer };
  };

/** The entries of `value` that `readers` knows as facts. */
function factsOf(
  value: Value,
  at: string,
  readers: Readonly<Record<string, Read<Fact["value"]>>>,
  sources: Sources,
  layer: Layer,
): Record<string, Fact> {
  return Object.fromEntries(
    Object.entries(readers).flatMap(([name, read]) =>
      value[name] === undefined
        ? []
        : [[name, factOf(read, sources, layer)(value[name], `${at}.${name}`)]],
    ),
  );
}

/** Refuses a field that is neither a fact nor one of `others`. */
function onlyKnown(
  value: Value,
  at: string,
  readers: Readonly<Record<string, unknown>>,
  others: readonly string[],
): void {
  const strange = Object.keys(value).find(
    (name) => !Object.hasOwn(readers, name) && !others.includes(name),
  );
  if (strange !== undefined) refuse(`${at}.${strange}`, "no such field");
}

const scoreOf =
  (sources: Sources, layer: Layer): Read<Score> =>
  (value, at) => {
    const { from, ...score } = fields<
      Omit<Score, "source" | "layer"> & { from: Source }
    >(
      value,
      at,
      {
        name: line,
        version: line,
        value: amount,
        unit: line,
        effort: oneOf(EFFORTS),
        from: named(sources),
      },
      ["name", "version", "value", "unit", "from"],
    );
    return { ...score, source: from, layer };
  };

const supplierOf =
  (sources: Sources, layer: Layer): Read<Partial<Supplier>> =>
  (value, at) => {
    const given = mapping(value, at);
    onlyKnown(given, at, SUPPLIER_FACTS, ["ids", "harnesses"]);
    const { ids, harnesses } = given;
    const id = matching(MODEL_ID, "a model identifier");
    return {
      ...(ids === undefined ? {} : { ids: listOf(id)(ids, `${at}.ids`) }),
      ...(harnesses === undefined
        ? {}
        : {
            harnesses: listOf(oneOf(TOOL_IDS))(harnesses, `${at}.harnesses`),
          }),
      facts: factsOf(given, at, SUPPLIER_FACTS, sources, layer),
    };
  };

const MEASURES = ["first_go", "repair_rounds", "minutes", "cost_usd"] as const;

const measurement: Read<Measurement> = (value, at) => {
  const read = fields<Measurement>(
    value,
    at,
    {
      stage: oneOf(STAGES),
      effort: oneOf(EFFORTS),
      runs: count,
      from: day,
      to: day,
      first_go: share,
      repair_rounds: amount,
      minutes: amount,
      cost_usd: amount,
    },
    ["stage", "runs", "from", "to"],
  );
  if (MEASURES.every((name) => read[name] === undefined))
    refuse(at, `one of ${MEASURES.join(", ")}`);
  if (read.from > read.to) refuse(`${at}.to`, "a day that is not before from");
  return read;
};

const familyIn: Read<Family> = (value, at) => {
  const read = fields<Family>(value, at, { runtime: line, alias: line }, [
    "runtime",
    "alias",
  ]);
  return familyOf(read.runtime, read.alias) === undefined
    ? refuse(at, "a family in plugin/shared/model-families.ts")
    : read;
};

const OTHER_FIELDS = [
  "name",
  "maker",
  "family",
  "sources",
  "scores",
  "suppliers",
  "measured",
];

const profileOf =
  (layer: Layer): Read<Partly> =>
  (value, at) => {
    const given = mapping(value, at);
    onlyKnown(given, at, MODEL_FACTS, OTHER_FIELDS);
    const sources: Sources = entries(
      given.sources === undefined ? {} : given.sources,
      `${at}.sources`,
      source,
    );
    const optional = <T>(name: string, read: Read<T>) =>
      given[name] === undefined
        ? {}
        : { [name]: read(given[name], `${at}.${name}`) };
    if (layer === "jig" && given.measured !== undefined)
      refuse(`${at}.measured`, "no measurement in the shipped profiles");
    return {
      ...optional("name", line),
      ...optional("maker", line),
      ...optional("family", familyIn),
      ...optional("scores", listOf(scoreOf(sources, layer))),
      ...optional("measured", listOf(measurement)),
      ...optional("suppliers", (each, where) =>
        entries(each, where, supplierOf(sources, layer)),
      ),
      facts: factsOf(given, at, MODEL_FACTS, sources, layer),
    };
  };

/** What one file states, or the first field that is refused. */
function parseLayer(
  text: string,
  path: string,
  layer: Layer,
): Outcome<Readonly<Record<string, Partly>>, "invalid-profiles"> {
  const parsed = attempt(
    "invalid-profiles",
    `${path} does not read as YAML`,
    () => load(text),
  );
  if (!parsed.ok) return parsed;
  return refusing(path, () => {
    const { models } = fields<{ version: 1; models: Record<string, Partly> }>(
      parsed.value,
      "",
      {
        version: (value, at) => (value === 1 ? 1 : refuse(at, "1")),
        models: (value, at) => entries(value, at, profileOf(layer)),
      },
      ["version", "models"],
    );
    return models;
  });
}

/** `read`'s value, with a refusal inside it as a failure that names the file. */
function refusing<T>(
  path: string,
  read: () => T,
): Outcome<T, "invalid-profiles"> {
  try {
    return ok(read());
  } catch (error) {
    if (error instanceof Refused)
      return failed("invalid-profiles", `${path}: ${error.message}`, error);
    throw error;
  }
}

function mergedSupplier(
  at: string,
  base: Partial<Supplier> | undefined,
  over: Partial<Supplier>,
): Supplier {
  return {
    ids: over.ids ?? base?.ids ?? refuse(`${at}.ids`, "a value"),
    harnesses:
      over.harnesses ?? base?.harnesses ?? refuse(`${at}.harnesses`, "a value"),
    facts: { ...base?.facts, ...over.facts },
  };
}

function mergedSuppliers(at: string, base: Partly, over: Partly) {
  const offers = { ...base.suppliers, ...over.suppliers };
  if (Object.keys(offers).length === 0) refuse(at, "at least one supplier");
  return Object.fromEntries(
    Object.entries(offers).map(([key, offer]) => [
      key,
      mergedSupplier(`${at}.${key}`, base.suppliers?.[key], offer),
    ]),
  );
}

/** The names and identifiers `over` states; they carry no source that would tell their layer. */
const installedNames = (over: Partly): string[] => [
  ...(["name", "maker", "family"] as const).filter((name) => over[name]),
  ...Object.entries(over.suppliers ?? {}).flatMap(([key, offer]) =>
    (["ids", "harnesses"] as const)
      .filter((name) => offer[name])
      .map((name) => `suppliers.${key}.${name}`),
  ),
];

function merged(at: string, base: Partly, over: Partly): Profile {
  const {
    name,
    maker,
    family,
    scores = [],
    measured = [],
  } = {
    ...base,
    ...over,
  };
  return {
    name: name ?? refuse(`${at}.name`, "a value"),
    maker: maker ?? refuse(`${at}.maker`, "a value"),
    ...(family === undefined ? {} : { family }),
    facts: { ...base.facts, ...over.facts },
    scores,
    suppliers: mergedSuppliers(`${at}.suppliers`, base, over),
    measured,
    installed: installedNames(over),
  };
}

/** Refuses an identifier that another offer or another model's key claims, since a lookup by it would have two answers. */
function uniqueIds(profiles: Profiles): void {
  const claims = Object.entries(profiles).flatMap(([key, { suppliers }]) =>
    Object.entries(suppliers).flatMap(([supplier, { ids }]) =>
      ids.map((id) => ({
        id,
        key,
        at: `models.${key}.suppliers.${supplier}.ids`,
      })),
    ),
  );
  const seen = new Map<string, string>();
  for (const { id, key, at } of claims) {
    const isKey = id !== key && Object.hasOwn(profiles, id);
    const other = isKey ? `models.${id}` : seen.get(id);
    if (other !== undefined)
      refuse(at, `an identifier other than ${id}, which ${other} has`);
    seen.set(id, at);
  }
}

/** A file's text and the path a refusal names. */
export interface ProfileFile {
  readonly text: string;
  readonly path: string;
}

/** The shipped profiles with the installation's file over them, field by field. */
export function readProfiles(
  shipped: ProfileFile,
  own?: ProfileFile,
): Outcome<Profiles, "invalid-profiles"> {
  const base = parseLayer(shipped.text, shipped.path, "jig");
  if (!base.ok) return base;
  const over = own
    ? parseLayer(own.text, own.path, "installation")
    : ok<Readonly<Record<string, Partly>>>({});
  if (!over.ok) return over;
  return refusing((own ?? shipped).path, () => {
    const keys = new Set([
      ...Object.keys(base.value),
      ...Object.keys(over.value),
    ]);
    const profiles = Object.fromEntries(
      [...keys].map((key) => [
        key,
        merged(`models.${key}`, base.value[key] ?? {}, over.value[key] ?? {}),
      ]),
    );
    uniqueIds(profiles);
    return profiles;
  });
}

/** The profile a name means: its key, or an identifier one of its suppliers uses. */
export function findProfile(
  profiles: Profiles,
  name: string,
): readonly [string, Profile] | undefined {
  return Object.entries(profiles).find(
    ([key, { suppliers }]) =>
      key === name ||
      Object.values(suppliers).some(({ ids }) => ids.includes(name)),
  );
}

/** M0's tier of the model's family, from the one list that states it. */
export function tierOf({ family: known }: Profile): M0Tier | undefined {
  return known && familyOf(known.runtime, known.alias)?.tier;
}
