// Scope: compare one private file, in which an operator recorded what each host
// and the Hub hold, with the repositories the installation is meant to serve.
// It reads that file and nothing else: no host, forge, tracker or credential.
// The procedure is docs/runbooks/hub-inventory.md.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "Usage: bun --no-env-file tools/hub-install/inventory.ts <inventory.json> [--json]";
const HOUR_MS = 3_600_000;

/** A repository by the IDs that a rename or a second clone doesn't change. */
interface RepositoryKey {
  readonly forge: string;
  readonly repositoryId: string;
}

interface Tracker {
  readonly instance: string;
  readonly namespace: string;
}

/** One source that a Hub holds for a repository: the repository itself, or a
 * tracker elsewhere whose items it works on. Each has a binding of its own. */
interface Binding extends RepositoryKey {
  readonly source: "repository" | Tracker;
  readonly publisher: string;
  readonly hub: string;
  readonly generation: number;
  readonly verifiedAt: string;
}

interface Intended extends RepositoryKey {
  readonly name: string;
  /** Why this repository waits. It then needs none of the fields below. */
  readonly wait?: string;
  readonly tracker?: Tracker;
  readonly publisher?: string;
  readonly hosts?: readonly string[];
  readonly account?: string;
  readonly payer?: string;
  readonly initialWriter?: string;
  readonly trialScope?: string;
  readonly rollbackOwner?: string;
  /** The row revision that an operator approved for the first run. */
  readonly approvedRevision?: string;
}

interface Registration extends RepositoryKey {
  readonly host: string;
  /** Whether that host's earlier automation is proved stopped. */
  readonly stopped: boolean;
}

interface Person {
  readonly person: string;
  /** What the Hub's grant allows, as it names it. */
  readonly capabilities: readonly string[];
  readonly granted: readonly RepositoryKey[];
  readonly chosen: readonly RepositoryKey[];
}

export interface Inventory {
  readonly version: 1;
  readonly hub: string;
  readonly bindingMaxAgeHours: number;
  readonly hosts: readonly {
    readonly host: string;
    readonly checkouts: readonly RepositoryKey[];
  }[];
  readonly registrations: readonly Registration[];
  readonly bindings: readonly Binding[];
  readonly repositories: readonly Intended[];
  readonly people: readonly Person[];
}

export interface InventoryRow extends RepositoryKey {
  readonly name: string | null;
  readonly state: "ready" | "hold" | "waits";
  /** What keeps it closed. Empty only when `state` is `ready`. */
  readonly holds: readonly string[];
  /** What the operator confirms when this scope is activated. */
  readonly confirm: readonly string[];
  readonly initialWriter: string | null;
  readonly trialScope: string | null;
  readonly rollbackOwner: string | null;
  /** Changes with every fact that an approval rests on. */
  readonly revision: string;
}

export interface PersonRow {
  readonly person: string;
  readonly mayDiscover: readonly string[];
  readonly worksOn: readonly string[];
  readonly outsideGrant: readonly string[];
}

const keyOf = ({ forge, repositoryId }: RepositoryKey) =>
  JSON.stringify([forge, repositoryId]);
const nameOf = ({ forge, repositoryId }: RepositoryKey) =>
  `${forge}#${repositoryId}`;

/** Refuses a field that is missing, misspelled or of another kind: read past
 * it, and a hold would go unreported. */
type Check = (value: unknown, at: string) => void;

function must(ok: boolean, at: string, what: string): asserts ok {
  if (!ok) throw new HubInstallError(`${at} must be ${what}`);
}
const text: Check = (value, at) =>
  must(typeof value === "string" && value.trim() !== "", at, "non-empty text");
const count: Check = (value, at) =>
  must(
    Number.isSafeInteger(value) && Number(value) > 0,
    at,
    "a whole number above 0",
  );
const flag: Check = (value, at) =>
  must(typeof value === "boolean", at, "true or false");
const time: Check = (value, at) =>
  must(
    typeof value === "string" && value.endsWith("Z") && isInstant(value),
    at,
    "a UTC time",
  );

function isInstant(value: string): boolean {
  try {
    return Boolean(Temporal.Instant.from(value));
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

const list =
  (item: Check): Check =>
  (value, at) => {
    must(Array.isArray(value), at, "a list");
    for (const [index, entry] of value.entries())
      item(entry, `${at}[${index}]`);
  };

const object =
  (
    required: Readonly<Record<string, Check>>,
    optional: Readonly<Record<string, Check>> = {},
  ): Check =>
  (value, at) => {
    must(isRecord(value), at, "an object");
    const known = { ...required, ...optional };
    for (const field of Object.keys(value))
      if (!Object.hasOwn(known, field))
        throw new HubInstallError(`${at} has an unknown field "${field}"`);
    for (const [field, check] of Object.entries(known))
      if (value[field] !== undefined || Object.hasOwn(required, field))
        check(value[field], `${at}.${field}`);
  };

const repository = { forge: text, repositoryId: text };
const tracker = object({ instance: text, namespace: text });
const source: Check = (value, at) => {
  must(
    value === "repository" || isRecord(value),
    at,
    '"repository" or a tracker',
  );
  if (value !== "repository") tracker(value, at);
};
const inventoryFile = object({
  version: (value, at) => must(value === 1, at, "1"),
  hub: text,
  bindingMaxAgeHours: count,
  hosts: list(object({ host: text, checkouts: list(object(repository)) })),
  registrations: list(object({ ...repository, host: text, stopped: flag })),
  bindings: list(
    object({
      ...repository,
      source,
      publisher: text,
      hub: text,
      generation: count,
      verifiedAt: time,
    }),
  ),
  repositories: list(
    object(
      { ...repository, name: text },
      {
        wait: text,
        tracker,
        publisher: text,
        hosts: list(text),
        account: text,
        payer: text,
        initialWriter: text,
        trialScope: text,
        rollbackOwner: text,
        approvedRevision: text,
      },
    ),
  ),
  people: list(
    object({
      person: text,
      capabilities: list(text),
      granted: list(object(repository)),
      chosen: list(object(repository)),
    }),
  ),
});

function unique(keys: readonly string[], what: string): void {
  const twice = keys.find((key, index) => keys.indexOf(key) !== index);
  if (twice !== undefined)
    throw new HubInstallError(`${what} names ${twice} twice`);
}

export function readInventory(value: unknown): Inventory {
  inventoryFile(value, "inventory");
  const inventory = value as Inventory;
  unique(inventory.repositories.map(keyOf), "inventory.repositories");
  unique(
    inventory.hosts.map(({ host }) => host),
    "inventory.hosts",
  );
  unique(
    inventory.people.map(({ person }) => person),
    "inventory.people",
  );
  return inventory;
}

const sameTracker = (a: Tracker, b: Tracker) =>
  a.instance === b.instance && a.namespace === b.namespace;

function bindingHolds(
  { hub, bindingMaxAgeHours, bindings }: Inventory,
  row: Intended,
  now: Temporal.Instant,
): string[] {
  const own = bindings.filter((binding) => keyOf(binding) === keyOf(row));
  const repository = own.filter(({ source }) => source === "repository");
  const trackers = own.filter(({ source }) => source !== "repository");
  // A repository's own issues belong to its own source.
  const { forge, repositoryId, tracker } = row;
  const elsewhere =
    tracker !== undefined &&
    !sameTracker(tracker, { instance: forge, namespace: repositoryId });
  const wrong =
    repository.length > 1 ||
    trackers.length > (elsewhere ? 1 : 0) ||
    own.some(
      (binding) =>
        binding.hub !== hub ||
        binding.publisher !== row.publisher ||
        (binding.source !== "repository" &&
          !(tracker && sameTracker(binding.source, tracker))),
    );
  const stale = own.some(({ verifiedAt }) => {
    const age =
      now.epochMilliseconds -
      Temporal.Instant.from(verifiedAt).epochMilliseconds;
    // A time that is still to come proves no reading.
    return age < 0 || age > bindingMaxAgeHours * HOUR_MS;
  });
  return [
    ...(repository.length ? [] : ["binding-missing:repository"]),
    ...(elsewhere && !trackers.length ? ["binding-missing:tracker"] : []),
    ...(wrong ? ["binding-conflict"] : []),
    ...(stale ? ["binding-stale"] : []),
  ];
}

function hostHolds(inventory: Inventory, row: Intended): string[] {
  const eligible = row.hosts ?? [];
  if (!eligible.length) return ["host-missing"];
  return eligible.flatMap((host) => {
    const known = inventory.hosts.find((candidate) => candidate.host === host);
    if (!known) return [`host-unknown:${host}`];
    return known.checkouts.some((checkout) => keyOf(checkout) === keyOf(row))
      ? []
      : [`checkout-missing:${host}`];
  });
}

const REQUIRED = [
  "tracker",
  "publisher",
  "account",
  "payer",
  "initialWriter",
  "trialScope",
  "rollbackOwner",
] as const satisfies readonly (keyof Intended)[];

function rowHolds(
  inventory: Inventory,
  row: Intended,
  now: Temporal.Instant,
): string[] {
  const writer = row.initialWriter;
  return [
    ...REQUIRED.filter((field) => row[field] === undefined).map(
      (field) => `${field}-missing`,
    ),
    ...bindingHolds(inventory, row, now),
    ...hostHolds(inventory, row),
    ...(writer !== undefined && !row.hosts?.includes(writer)
      ? ["initialWriter-ineligible"]
      : []),
    ...inventory.registrations
      .filter((earlier) => keyOf(earlier) === keyOf(row) && !earlier.stopped)
      .map(({ host }) => `earlier-writer:${host}`),
  ];
}

/** The same order on every machine, whatever its language. */
const byCode = (a: string, b: string) => (a < b ? -1 : Number(a > b));

/** What an approval of this row rests on: the row itself and every fact that
 * was read about its repository. */
function revisionOf(
  { hub, hosts, registrations, bindings }: Inventory,
  key: RepositoryKey,
  row?: Intended,
): string {
  const about = <T extends RepositoryKey>(list: readonly T[]) =>
    list.filter((entry) => keyOf(entry) === keyOf(key));
  const { approvedRevision: _approval, ...decided } = row ?? {};
  // A binding that was only read again has not changed.
  const bound = about(bindings).map(({ verifiedAt: _at, ...rest }) => rest);
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value
          .map(canonical)
          .sort((a, b) => byCode(JSON.stringify(a), JSON.stringify(b)))
      : isRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort(byCode)
              .map((field) => [field, canonical(value[field])]),
          )
        : value;
  const facts = {
    hub,
    decided,
    bound,
    registered: about(registrations),
    onHosts: hosts
      .map(({ host, checkouts }) => ({ host, count: about(checkouts).length }))
      .filter(({ count }) => count),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(facts)))
    .digest("hex")
    .slice(0, 16);
}

function confirmations(
  inventory: Inventory,
  key: RepositoryKey,
  row?: Intended,
): string[] {
  const { hosts, registrations } = inventory;
  const same = (entry: RepositoryKey) => keyOf(entry) === keyOf(key);
  const earlier = registrations.filter(same);
  return [
    ...(row?.initialWriter
      ? [`only ${row.initialWriter} writes until the first run is accepted`]
      : []),
    // One that still runs is a hold, and nothing to confirm yet.
    ...earlier
      .filter(({ stopped }) => stopped)
      .map(({ host }) => `earlier automation on ${host} is stopped`),
    ...(earlier.length ? [] : ["no earlier registration names it"]),
    ...hosts.flatMap(({ host, checkouts }) => {
      const count = checkouts.filter(same).length;
      return count > 1 ? [`${host} has ${count} checkouts of it`] : [];
    }),
  ];
}

function holdsOf(
  inventory: Inventory,
  row: Intended | undefined,
  revision: string,
  now: Temporal.Instant,
): string[] {
  if (!row) return ["not-in-inventory"];
  if (row.wait !== undefined) return [`waits: ${row.wait}`];
  const holds = rowHolds(inventory, row, now);
  if (row.approvedRevision === undefined) return [...holds, "not-approved"];
  return row.approvedRevision === revision
    ? holds
    : [...holds, "approval-outdated"];
}

/** What the plan says of a repository, with null where it says nothing. */
function planned(row: Partial<Intended>) {
  const {
    name = null,
    initialWriter = null,
    trialScope = null,
    rollbackOwner = null,
  } = row;
  return { name, initialWriter, trialScope, rollbackOwner };
}

function rowOf(
  inventory: Inventory,
  key: RepositoryKey,
  row: Intended | undefined,
  now: Temporal.Instant,
): InventoryRow {
  const revision = revisionOf(inventory, key, row);
  const holds = holdsOf(inventory, row, revision, now);
  const closed = row?.wait === undefined ? "hold" : "waits";
  const { name, ...rest } = planned(row ?? {});
  return {
    ...key,
    name,
    state: holds.length ? closed : "ready",
    holds,
    confirm: confirmations(inventory, key, row),
    ...rest,
    revision,
  };
}

export function reconcile(
  inventory: Inventory,
  now: Temporal.Instant,
): {
  rows: InventoryRow[];
  people: PersonRow[];
} {
  const intended = new Map(
    inventory.repositories.map((row) => [keyOf(row), row]),
  );
  const all = new Map<string, RepositoryKey>(intended);
  for (const { forge, repositoryId } of [
    ...inventory.hosts.flatMap(({ checkouts }) => checkouts),
    ...inventory.registrations,
    ...inventory.bindings,
  ]) {
    const key = { forge, repositoryId };
    if (!all.has(keyOf(key))) all.set(keyOf(key), key);
  }
  const rows = [...all].map(([id, { forge, repositoryId }]) =>
    rowOf(inventory, { forge, repositoryId }, intended.get(id), now),
  );
  // Only a grant lets a person see a repository. A checkout or a registration
  // is about a host, so neither is read here.
  const people = inventory.people.map((entry) => {
    const { person, capabilities, chosen } = entry;
    // The Hub shows work only to a grant that also has this capability.
    const granted = capabilities.includes("work.read") ? entry.granted : [];
    const may = new Set(granted.map(keyOf));
    const names = (keys: readonly RepositoryKey[]) => [
      ...new Set(keys.map(nameOf)),
    ];
    return {
      person,
      mayDiscover: names(granted),
      worksOn: names(chosen.filter((key) => may.has(keyOf(key)))),
      outsideGrant: names(chosen.filter((key) => !may.has(keyOf(key)))),
    };
  });
  return { rows, people };
}

function printed({ rows, people }: ReturnType<typeof reconcile>): string {
  const lines = ["Registered for execution"];
  for (const row of rows) {
    lines.push(
      `  ${row.state.padEnd(5)}  ${row.name ?? nameOf(row)}  revision ${row.revision}`,
      ...row.holds.map((hold) => `         hold: ${hold}`),
      ...row.confirm.map((what) => `         confirm: ${what}`),
    );
    if (row.trialScope)
      lines.push(
        `         first run: ${row.trialScope}; way back: ${row.rollbackOwner ?? "nobody"}`,
      );
  }
  const known = new Map(rows.map((row) => [nameOf(row), row.name]));
  const listed = (names: readonly string[]) =>
    names.map((name) => known.get(name) ?? name).join(", ") || "nothing";
  lines.push("People");
  for (const { person, mayDiscover, worksOn, outsideGrant } of people)
    lines.push(
      `  ${person}`,
      `         may discover: ${listed(mayDiscover)}`,
      `         works on: ${listed(worksOn)}`,
      ...(outsideGrant.length
        ? [`         outside the grant: ${listed(outsideGrant)}`]
        : []),
    );
  return lines.join("\n");
}

function main(): number {
  const { values, positionals } = strictOptions(
    {
      args: process.argv.slice(2),
      options: { json: { type: "boolean" } },
      allowPositionals: true,
    },
    USAGE,
  );
  const [file, extra] = positionals;
  if (!file || extra) throw new HubInstallError(USAGE);
  const result = reconcile(
    readInventory(JSON.parse(readFileSync(file, "utf8"))),
    Temporal.Now.instant(),
  );
  console.log(values.json ? JSON.stringify(result, null, 2) : printed(result));
  const open =
    result.rows.some(({ state }) => state === "hold") ||
    result.people.some(({ outsideGrant }) => outsideGrant.length);
  return open ? 1 : 0;
}

if (import.meta.main) cli(main);
