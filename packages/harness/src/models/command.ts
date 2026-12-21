// Scope: `jig models [<model>] [--json]`: the model profiles as a person reads
// them, each value with the layer it came from, its source and its age. It
// reads two files, asks nothing of the network and changes nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errnoCode } from "../../../../plugin/shared/errors.ts";
import {
  type ModelFamily,
  familyOf,
} from "../../../../plugin/shared/model-families.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { currentIso } from "../../../../plugin/shared/time.ts";
import { errorName, EXIT, exitCodeOf, guidance, refuse } from "../refusal.ts";
import {
  type Fact,
  findProfile,
  type Measurement,
  type Price,
  type Profile,
  type ProfileFile,
  type Profiles,
  readProfiles,
  type Score,
  type Source,
  tierOf,
} from "./catalog.ts";
import shipped from "./catalog.yaml" with { type: "text" };

const USAGE = "usage: jig models [<model>] [--json]";
const SHIPPED_PATH = "the shipped profiles";
/** The installation's own file, in its Jig home. */
const OWN_FILE = "models.yaml";
/** A fact older than this is marked: a vendor ships a model about monthly. */
const OLD_AFTER_DAYS = 30;
/** Fewer runs than this say little about a model. */
const FIRM_RUNS = 30;

const ageOf = (readOn: string, today: string): number =>
  Temporal.PlainDate.from(readOn).until(today, { largestUnit: "day" }).days;

const isOld = (source: Source, today: string): boolean =>
  ageOf(source.readOn, today) > OLD_AFTER_DAYS;

const isPrice = (value: Fact["value"]): value is Price =>
  typeof value === "object" && "currency" in value;

function shown(value: Fact["value"]): string {
  if (!isPrice(value))
    return Array.isArray(value) ? value.join(", ") : String(value);
  const { currency, input, output, cache_read, cache_write } = value;
  return [
    `${currency} ${input} in`,
    `${output} out`,
    ...(cache_read === undefined ? [] : [`${cache_read} cache read`]),
    ...(cache_write === undefined ? [] : [`${cache_write} cache write`]),
  ].join(", ");
}

/** `value [layer, read 2026-12-21, OLD] address`. */
function factLine(
  name: string,
  value: string,
  { layer, source }: Pick<Fact, "layer" | "source">,
  today: string,
): string {
  const old = isOld(source, today) ? ", OLD" : "";
  return `  ${name}: ${value}\n    [${layer}, read ${source.readOn}${old}] ${source.url}`;
}

function measuredLine(measured: Measurement): string {
  const { stage, effort, runs, from, to } = measured;
  const parts = [
    ["published at the first attempt", measured.first_go],
    ["median repair rounds", measured.repair_rounds],
    ["median minutes", measured.minutes],
    ["median cost in USD", measured.cost_usd],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : [`${name} ${value}`],
  );
  const few = runs < FIRM_RUNS ? ", PRELIMINARY" : "";
  return `  ${stage}${effort ? ` at ${effort}` : ""}: ${parts.join(", ")}\n    [${runs} runs, ${from} to ${to}${few}]`;
}

const scoreLine = (score: Score, today: string): string =>
  factLine(
    `${score.name} ${score.version}`,
    `${score.value} ${score.unit}${score.effort ? ` at ${score.effort}` : ""}`,
    score,
    today,
  );

/** The model the families list names for this profile's family, where the profile's suppliers do not serve it. */
export function driftOf(profile: Profile): ModelFamily | undefined {
  const known =
    profile.family && familyOf(profile.family.runtime, profile.family.alias);
  const ids = Object.values(profile.suppliers).flatMap(({ ids }) => ids);
  return known && !ids.includes(known.model) ? known : undefined;
}

const tierText = (profile: Profile): string =>
  tierOf(profile) ?? "not classified";

function driftLines(profile: Profile): string[] {
  const drift = driftOf(profile);
  return drift
    ? [
        `  note: Jig's families list still names ${drift.model} for ${drift.alias}`,
      ]
    : [];
}

const sentence = (name: string) => name.replaceAll("_", " ");

/** One profile, what the installation measured before what anybody claims. */
export function describe(key: string, profile: Profile, today: string): string {
  const facts = (from: Readonly<Record<string, Fact>>) =>
    Object.entries(from).map(([name, fact]) =>
      factLine(sentence(name), shown(fact.value), fact, today),
    );
  return [
    `${profile.name} (${key}), ${profile.maker}`,
    `  tier: ${tierText(profile)}`,
    ...driftLines(profile),
    ...(profile.installed.length > 0
      ? [`  set by the installation: ${profile.installed.join(", ")}`]
      : []),
    "Measured here",
    ...(profile.measured.length > 0
      ? profile.measured.map(measuredLine)
      : ["  nothing yet"]),
    "Claimed",
    ...facts(profile.facts),
    ...profile.scores.map((score) => scoreLine(score, today)),
    ...Object.entries(profile.suppliers).flatMap(
      ([name, { ids, harnesses, facts: offered }]) => [
        `Supplier ${name}: ${ids.join(", ")} (run by ${harnesses.join(", ")})`,
        ...facts(offered),
      ],
    ),
  ].join("\n");
}

/** The names of the facts and scores that are old. */
function oldFacts(profile: Profile, today: string): string[] {
  const facts: [string, Source][] = [
    ...Object.entries(profile.facts).map(
      ([name, { source }]): [string, Source] => [name, source],
    ),
    ...profile.scores.map(({ name, version, source }): [string, Source] => [
      `scores.${name} ${version}`,
      source,
    ]),
    ...Object.entries(profile.suppliers).flatMap(([supplier, { facts }]) =>
      Object.entries(facts).map(([name, { source }]): [string, Source] => [
        `suppliers.${supplier}.${name}`,
        source,
      ]),
    ),
  ];
  return facts
    .filter(([, source]) => isOld(source, today))
    .map(([name]) => name);
}

/** What the overview adds to a value that is old or not Jig's own. */
function marks({ layer, source }: Fact, today: string): string {
  const said = [
    ...(layer === "jig" ? [] : [layer]),
    ...(isOld(source, today) ? ["OLD"] : []),
  ];
  return said.length > 0 ? ` (${said.join(", ")})` : "";
}

function priceText(supplier: string, fact: Fact | undefined, today: string) {
  if (!fact || !isPrice(fact.value)) return [];
  const { currency, input, output } = fact.value;
  return [`${supplier} ${currency} ${input}/${output}${marks(fact, today)}`];
}

/** One line for each model, with what a person compares first. */
export function overview(profiles: Profiles, today: string): string {
  return Object.entries(profiles)
    .flatMap(([key, profile]) => {
      const { default_effort: effort } = profile.facts;
      const prices = Object.entries(profile.suppliers).flatMap(
        ([supplier, { facts }]) => priceText(supplier, facts.price, today),
      );
      const old = oldFacts(profile, today).length;
      const parts = [
        `${key}: ${tierText(profile)}`,
        ...(effort
          ? [`default effort ${shown(effort.value)}${marks(effort, today)}`]
          : []),
        ...(prices.length > 0 ? [prices.join(", ")] : []),
        ...(old > 0 ? [`OLD facts: ${old}`] : []),
      ];
      return [parts.join("; "), ...driftLines(profile)];
    })
    .join("\n");
}

/** The installation's file, or undefined where it has none. */
function ownFile(home: string): ProfileFile | undefined {
  const path = join(home, OWN_FILE);
  try {
    return { text: readFileSync(path, "utf8"), path };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** The profiles this installation has, or why they are refused. */
function installed(home: string): ReturnType<typeof readProfiles> {
  const base = { text: shipped as unknown as string, path: SHIPPED_PATH };
  try {
    return readProfiles(base, ownFile(home));
  } catch (error) {
    return {
      ok: false,
      failure: {
        code: "invalid-profiles",
        reason: `${join(home, OWN_FILE)} cannot be read (${errorName(error)})`,
      },
    };
  }
}

function refused(reason: string): number {
  const refusal = refuse("invalid-request", reason);
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

const argumentsOf = (args: readonly string[]) =>
  attempt("invalid-request", USAGE, () =>
    parseArgs({
      args: [...args],
      options: { json: { type: "boolean" }, help: { type: "boolean" } },
      allowPositionals: true,
    }),
  );

export function runModels(args: readonly string[], home: string): number {
  const parsed = argumentsOf(args);
  if (!parsed.ok) return refused(parsed.failure.reason);
  const { positionals, values } = parsed.value;
  if (values.help) {
    console.log(USAGE);
    return EXIT.done;
  }
  if (positionals.length > 1) return refused(USAGE);
  const read = installed(home);
  if (!read.ok) return refused(read.failure.reason);
  const [name] = positionals;
  const found = name === undefined ? undefined : findProfile(read.value, name);
  if (name !== undefined && found === undefined)
    return refused(`no profile for ${name}; \`jig models\` lists them`);
  const today = currentIso().slice(0, 10);
  if (values.json)
    console.log(
      JSON.stringify({
        schema: "jig-models/v1",
        today,
        oldAfterDays: OLD_AFTER_DAYS,
        models: Object.fromEntries(
          (found ? [found] : Object.entries(read.value)).map(
            ([key, profile]) => [
              key,
              {
                ...profile,
                tier: tierOf(profile) ?? null,
                familiesListNames: driftOf(profile)?.model ?? null,
                oldFacts: oldFacts(profile, today),
              },
            ],
          ),
        ),
      }),
    );
  else
    console.log(
      found ? describe(...found, today) : overview(read.value, today),
    );
  return EXIT.done;
}
