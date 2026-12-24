/**
 * What this host lets a procedure read, send and spend, read from disk again
 * at every launch and every send
 * ([ADR-0032](../../docs/adr/ADR-0032-procedure-permissions.md)).
 *
 * Authority is an intersection: what the procedure asks, what its repository
 * allows, what this host grants, and an account of the machine file whose
 * charge can be bounded. A part that is missing, unreadable, stale or wrong
 * denies the whole. Nothing is remembered between two readings, so a grant a
 * person withdraws is gone at the next one.
 *
 * The grants are one private file, `procedures/host.yaml` under the Jig home:
 *
 * ```yaml
 * version: 1
 * repositories:
 *   example/app:
 *     allowed_providers: [anthropic]        # copied from the repository's own policy
 *     revision: "0123456789abcdef0123456789abcdef01234567"   # the full commit it was copied at
 *     recorded_at: "2026-12-16T08:00:00Z"   # quoted, like the revision
 *     instances:
 *       service-tests:
 *         access: [snapshot.read, judge.send]
 *         profile: investigator
 *         destination: local                # where the report stays
 *         limits: {judge_ms: 120000}        # each may only lower the pilot's ceiling
 * profiles:
 *   investigator:
 *     account: judge                        # a provider account of the machine file
 *     model: example-model-1                # its exact id there
 *     effort: medium
 *     destination: api.example.com          # the one host a request may reach
 * ```
 *
 * A replay asks nobody else anything, so the copy of the repository's provider
 * list is the only one a send is checked against. It is good for
 * `POLICY_MAX_AGE`, and is never read from a checkout, which is what a
 * procedure examines. For the same reason the file may not lie in a Git
 * working tree, where a commit could write it.
 *
 * `Authority.binding` is a digest of everything that decides where a request
 * goes and what it may cost. A run keeps the one it was prepared with; another
 * one later is a route that drifted, which no run follows.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type MachineAccount,
  type MachineFile,
  machineFilePath,
  parseMachineFileText,
} from "../../packages/harness/src/shared/machine-file/config.ts";
import {
  type Checked,
  each,
  invalid,
  only,
  text,
} from "../../packages/harness/src/shared/machine-file/values.ts";
import {
  type ProviderAccount,
  providerHold,
} from "../../packages/harness/src/shared/machine-file/provider-account.ts";
import {
  allowedProviders,
  providerRefusal,
} from "../../packages/harness/src/shared/machine-file/provider-allow.ts";
import {
  compatibleRoute,
  PROVIDER_PROFILE_HOSTS,
} from "../../packages/harness/src/shared/machine-file/provider-environment.ts";
import { isMapping, jigHome } from "../../plugin/shared/config-layers.ts";
import { errnoCode } from "../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { microsOf } from "../../packages/harness/src/shared/outbound/provider-money.ts";
import { currentMs, parseMs } from "../../plugin/shared/time.ts";
import { load } from "../../plugin/shared/yaml.ts";
import { digestOf } from "./canonical.ts";
import { CEILINGS } from "./contract.ts";

/** How long the copy of a repository's provider list may be relied on. */
export const POLICY_MAX_AGE = 7 * 24 * 3_600_000;

/** What a procedure may ask for: to read a frozen case, and to send it to the judge. */
export const ACCESS = ["snapshot.read", "judge.send"] as const;
export type Access = (typeof ACCESS)[number];

/** How much reasoning the judge is asked for, as the protocol spells it. */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** The limits in force, each at or under the pilot's ceiling. */
export type Limits = { readonly [Name in keyof typeof CEILINGS]: number };

/** What one procedure instance asks this host for. */
export interface AuthorityRequest {
  /** The canonical repository identity (`owner/name`). */
  repository: string;
  instance: string;
  /** All of it is needed: one the host does not grant denies the request. */
  access: readonly Access[];
  /** Optional logical profile name requested by the procedure; when supplied, must match the host's granted profile. */
  profile?: string | undefined;
  /** Limits of the procedure's own, which may only lower the host's. */
  limits: Partial<Limits>;
}

/** Where a host keeps what authority is read from, and its clock. */
export interface GrantSources {
  grantsFile: string;
  machineFile: string;
  now: () => number;
}

/** This host's own files, under the Jig home `env` names. */
export function hostSources(
  env: Record<string, string | undefined> = process.env,
): GrantSources {
  return {
    grantsFile: join(jigHome(env), "procedures", "host.yaml"),
    machineFile: machineFilePath(env),
    now: currentMs,
  };
}

/** The one approved way to the judge, and what it costs. */
export interface JudgeRoute {
  /** The account's name in the machine file, for a person. */
  account: string;
  /** The account's identity, which its budget and its ledger rows are kept under. */
  identity: string;
  provider: string;
  /** The address a request is posted to. */
  url: string;
  /** Whether the credential goes in the vendor's own key header or as a bearer token. */
  scheme: "api-key" | "bearer";
  model: string;
  effort: Effort;
  /** Micro-dollars per million tokens. */
  price: { input: number; output: number };
  /** Micro-dollars a day, and for one launch where the account names that. */
  cap: { daily: number; perRun: number | null; zone: string };
}

/** What one reading of the host's files allows. */
export interface Authority {
  /** The host-granted logical profile name for this instance. */
  profile: string;
  limits: Limits;
  route: JudgeRoute;
  /** The digest of where a request goes and what it may cost. */
  binding: string;
  /** How the account's credential is resolved: the machine file this reading saw and the reference it names, never the credential. */
  credential: { machine: MachineFile; reference: string };
}

type Denied<T> = Outcome<T, "denied">;

function denied(reason: string): Denied<never> {
  return failed("denied", reason);
}

/** The first directory at or above `dir` that a Git working tree starts in. */
export function treeAbove(dir: string): string | null {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return null;
  }
}

const isLink = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** `path` with every link resolved; one that does not exist yet is judged by the nearest directory above it that does. Any other failure, and a link to what does not exist, leaves open where it leads. */
function resolvedPath(path: string): Outcome<string, "unresolved"> {
  for (let at = resolve(path); ; at = dirname(at)) {
    const real = attempt("unresolved", `${at} cannot be resolved`, () =>
      realpathSync(at),
    );
    if (real.ok || errnoCode(real.failure.cause) !== "ENOENT") return real;
    if (dirname(at) === at || isLink(at)) return real;
  }
}

/**
 * Why the directory `dir` is no place for a host's private files; `null` when
 * it is one. They live in no Git working tree, neither as `dir` is named nor
 * where its links lead: a commit could write them, and a checkout could show
 * them. A directory whose links cannot be followed is no such place either.
 */
export function placeProblem(dir: string): string | null {
  const real = resolvedPath(dir);
  const tree = treeAbove(dir) ?? (real.ok ? treeAbove(real.value) : null);
  if (tree !== null)
    return `lies in the Git working tree ${tree}, and a host's private files live outside every checkout`;
  return real.ok ? null : `cannot be placed: ${real.failure.reason}`;
}

/** The same of the file `file`, which may itself be a link to another directory. */
export function filePlaceProblem(file: string): string | null {
  const real = resolvedPath(file);
  return (
    placeProblem(dirname(file)) ??
    (real.ok
      ? placeProblem(dirname(real.value))
      : `cannot be placed: ${real.failure.reason}`)
  );
}

/** The most of a grants file that is read. */
const LONGEST_GRANTS = 256 * 1024;

/** Why a file is not one this user alone decides; `null` when it is. */
function unsafeFile(stat: Stats): string | null {
  if (!stat.isFile()) return "is not a regular file";
  if (stat.uid !== process.getuid?.()) return "is not owned by this user";
  return (stat.mode & 0o022) === 0
    ? null
    : "is writable by group or others; run chmod 600 on it";
}

/** The grants file's text, checked on the descriptor it is read from, so nothing can be put in its place in between. */
function grantsText(file: string): Denied<string> {
  const problem = filePlaceProblem(file);
  if (problem !== null) return denied(`${file} ${problem}`);
  const read = attempt("denied", `${file} grants nothing`, () => {
    // A named pipe would hold an ordinary open until someone writes to it.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      const refusal =
        unsafeFile(stat) ??
        (stat.size > LONGEST_GRANTS ? "is too large for a grants file" : null);
      return refusal === null
        ? ok(readFileSync(fd, "utf8"))
        : denied(`${file} ${refusal}`);
    } finally {
      closeSync(fd);
    }
  });
  return read.ok ? read.value : read;
}

interface InstanceGrant {
  access: readonly Access[];
  profile: string;
  limits: Partial<Limits>;
}

interface RepositoryGrant {
  providers: string[] | null;
  recordedAt: number;
  instances: ReadonlyMap<string, InstanceGrant>;
}

interface Profile {
  account: string;
  model: string;
  effort: Effort;
  destination: string;
}

interface HostGrants {
  repositories: ReadonlyMap<string, RepositoryGrant>;
  profiles: ReadonlyMap<string, Profile>;
}

type Entry = Record<string, unknown>;

/** A mapping of names to entries, each read by `read`. */
function entries<T>(
  value: unknown,
  where: string,
  read: (entry: Entry, where: string) => Checked<T>,
): Checked<ReadonlyMap<string, T>> {
  if (!isMapping(value)) return invalid(`${where} must be a mapping`);
  const out = new Map<string, T>();
  for (const [name, entry] of Object.entries(value)) {
    const at = `${where}.${name}`;
    if (!isMapping(entry)) return invalid(`${at} must be a mapping`);
    const one = read(entry, at);
    if (!one.ok) return one;
    out.set(name, one.value);
  }
  return ok(out);
}

/** One of the words `known`. */
function word<T extends string>(
  value: unknown,
  known: readonly T[],
  where: string,
): Checked<T> {
  const found = known.find((one) => one === value);
  return found === undefined
    ? invalid(`${where} must be one of ${known.join(", ")}`)
    : ok(found);
}

/** Why `asked` is no limit this host can hold a run to; `null` when it is one. */
function limitRefusal(asked: unknown, ceiling: number): string | null {
  if (typeof asked !== "number" || !Number.isSafeInteger(asked) || asked < 1)
    return "must be a positive whole number";
  return asked > ceiling ? `may only lower the ceiling of ${ceiling}` : null;
}

/** Each limit's name in the grants file. */
const LIMIT_NAMES: Readonly<Record<string, keyof Limits>> = {
  check_ms: "checkMs",
  judge_ms: "judgeMs",
  input_tokens: "inputTokens",
  output_tokens: "outputTokens",
  procedure_micros: "procedureMicros",
  concurrent: "concurrent",
};

/** The limits `value` names, each checked against its ceiling. */
function limitsOf(
  value: unknown,
  names: Readonly<Record<string, keyof Limits>>,
  where: string,
): Checked<Partial<Limits>> {
  if (value === undefined) return ok({});
  if (!isMapping(value)) return invalid(`${where} must be a mapping`);
  const known = only(value, Object.keys(names), where);
  if (!known.ok) return known;
  const out: Partial<Record<keyof Limits, number>> = {};
  for (const [key, name] of Object.entries(names)) {
    const asked = value[key];
    if (asked === undefined) continue;
    const refusal = limitRefusal(asked, CEILINGS[name]);
    if (refusal !== null) return invalid(`${where}.${key} ${refusal}`);
    out[name] = asked as number;
  }
  return ok(out);
}

function instanceGrant(entry: Entry, where: string): Checked<InstanceGrant> {
  const known = only(
    entry,
    ["access", "profile", "destination", "limits"],
    where,
  );
  if (!known.ok) return known;
  if (!Array.isArray(entry.access))
    return invalid(`${where}.access must be a list`);
  const access = each(entry.access, (one, i) =>
    word(one, ACCESS, `${where}.access[${i}]`),
  );
  if (!access.ok) return access;
  const profile = text(entry.profile, `${where}.profile`);
  if (!profile.ok) return profile;
  const kept = word(entry.destination, ["local"], `${where}.destination`);
  if (!kept.ok) return kept;
  const limits = limitsOf(entry.limits, LIMIT_NAMES, `${where}.limits`);
  if (!limits.ok) return limits;
  return ok({
    access: access.value,
    profile: profile.value,
    limits: limits.value,
  });
}

/** Text YAML would read as a number or a time unless it is quoted. */
function quoted(value: unknown, form: RegExp, where: string, what: string) {
  return typeof value === "string" && form.test(value)
    ? ok(value)
    : invalid(`${where} must be ${what}, in quotes`);
}

function repositoryGrant(
  entry: Entry,
  where: string,
): Checked<RepositoryGrant> {
  const known = only(
    entry,
    ["allowed_providers", "revision", "recorded_at", "instances"],
    where,
  );
  if (!known.ok) return known;
  const providers = allowedProviders(entry.allowed_providers);
  if (!providers.ok) return invalid(`${where}: ${providers.failure.reason}`);
  const revision = quoted(
    entry.revision,
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/,
    `${where}.revision`,
    "the full commit the list was copied at",
  );
  if (!revision.ok) return revision;
  const recorded = quoted(
    entry.recorded_at,
    /T/,
    `${where}.recorded_at`,
    "the ISO instant the list was copied at",
  );
  if (!recorded.ok) return recorded;
  const instances = entries(
    entry.instances,
    `${where}.instances`,
    instanceGrant,
  );
  if (!instances.ok) return instances;
  return ok({
    providers: providers.value,
    recordedAt: parseMs(recorded.value),
    instances: instances.value,
  });
}

function profileOf(entry: Entry, where: string): Checked<Profile> {
  const known = only(
    entry,
    ["account", "model", "effort", "destination"],
    where,
  );
  if (!known.ok) return known;
  const names = each([entry.account, entry.model, entry.destination], (one) =>
    text(one, `${where}'s account, model and destination`),
  );
  if (!names.ok) return names;
  const effort = word(entry.effort, EFFORTS, `${where}.effort`);
  if (!effort.ok) return effort;
  const [account = "", model = "", destination = ""] = names.value;
  return ok({ account, model, destination, effort: effort.value });
}

function grantsOf(value: unknown): Checked<HostGrants> {
  if (!isMapping(value)) return invalid("the file must be a mapping");
  const known = only(
    value,
    ["version", "repositories", "profiles"],
    "the file",
  );
  if (!known.ok) return known;
  if (value.version !== 1) return invalid("version must be 1");
  const repositories = entries(
    value.repositories,
    "repositories",
    repositoryGrant,
  );
  if (!repositories.ok) return repositories;
  const profiles = entries(value.profiles, "profiles", profileOf);
  if (!profiles.ok) return profiles;
  return ok({ repositories: repositories.value, profiles: profiles.value });
}

/** The whole grants file, or why it grants nothing: one error anywhere in it denies every request, so no misspelled key is passed over. */
function readGrants(file: string): Denied<HostGrants> {
  const raw = grantsText(file);
  if (!raw.ok) return raw;
  const parsed = attempt("denied", `${file} is not YAML`, () =>
    load(raw.value),
  );
  if (!parsed.ok) return parsed;
  const grants = grantsOf(parsed.value);
  return grants.ok ? grants : denied(`${file}: ${grants.failure.reason}`);
}

/** Why the copy of the repository's provider list may not be relied on at `now`; `null` when it may. */
function staleCopy(recordedAt: number, now: number): string | null {
  if (!Number.isFinite(recordedAt)) return "carries no instant that reads";
  if (recordedAt > now) return "is dated in the future";
  return now - recordedAt > POLICY_MAX_AGE ? "is older than 7 days" : null;
}

interface Granted {
  instance: InstanceGrant;
  profile: Profile;
  providers: string[] | null;
}

/** The host's own grant for the request, with every access it asks for. */
function grantFor(
  request: AuthorityRequest,
  sources: GrantSources,
): Denied<Granted> {
  const grants = readGrants(sources.grantsFile);
  if (!grants.ok) return grants;
  const repository = grants.value.repositories.get(request.repository);
  if (repository === undefined)
    return denied(`this host grants nothing for ${request.repository}`);
  const instance = repository.instances.get(request.instance);
  if (instance === undefined)
    return denied(
      `this host grants nothing for ${request.repository}'s ${request.instance}`,
    );
  const missing = request.access.filter(
    (access) => !instance.access.includes(access),
  );
  if (missing.length > 0)
    return denied(
      `this host does not grant ${missing.join(", ")} to ${request.repository}'s ${request.instance}`,
    );
  if (request.profile !== undefined && instance.profile !== request.profile)
    return denied(
      `this host grants profile ${instance.profile}, not ${request.profile}, to ${request.repository}'s ${request.instance}`,
    );
  const stale = staleCopy(repository.recordedAt, sources.now());
  if (stale !== null)
    return denied(
      `the copy of ${request.repository}'s allowed_providers ${stale}; copy it again from the repository's own policy`,
    );
  const profile = grants.value.profiles.get(instance.profile);
  return profile === undefined
    ? denied(`this host has no profile named ${instance.profile}`)
    : ok({ instance, profile, providers: repository.providers });
}

/** The compatible protocol a judge request is written in, and the harness whose routes speak it. */
const MESSAGES = compatibleRoute("anthropic-messages");
/** The provider whose own API speaks it at its root, with a key header of its own. */
const OWN_API = "anthropic";

/** The address requests are posted to, when the account's route speaks the judge's protocol. */
function endpointOf(provider: ProviderAccount): string | null {
  if (provider.harness !== MESSAGES?.harness) return null;
  const own = PROVIDER_PROFILE_HOSTS[provider.provider]?.[0];
  const base =
    provider.baseUrl ?? (own === undefined ? null : `https://${own}`);
  return base === null ? null : `${base.replace(/\/$/, "")}/v1/messages`;
}

type Charge = Pick<JudgeRoute, "price" | "cap">;

/** A price per token and a cap a day, without which no worst case has a bound. */
function chargeOf(provider: ProviderAccount, model: string): Denied<Charge> {
  const cap = provider.spendCap;
  const daily = microsOf(cap?.daily ?? "");
  if (provider.billing !== "pay-per-token" || cap === null || daily === null)
    return denied(
      "the account is not billed per token under a daily cap, so a request's worst case has no bound",
    );
  // The exact id alone: a looser match could price another model.
  const listed = provider.models?.find((entry) => entry.id === model)?.price;
  const input = microsOf(listed?.input ?? "");
  const output = microsOf(listed?.output ?? "");
  if (!input || !output)
    return denied(
      `the account lists no price for exactly ${model}, so a request's worst case has no bound`,
    );
  return ok({
    price: { input, output },
    cap: {
      daily,
      perRun: cap.perRun === null ? null : microsOf(cap.perRun),
      zone: cap.timezone,
    },
  });
}

/** The route `profile` names on `account`, when the account may be used for it. */
function routeOf(
  profile: Profile,
  account: MachineAccount,
): Denied<{ route: JudgeRoute; reference: string }> {
  const provider = account.provider;
  if (provider === undefined)
    return denied(`${account.name} is not a provider account`);
  const held = providerHold(account);
  if (held !== null) return denied(`${account.name} is ${held}`);
  const url = endpointOf(provider);
  if (url === null)
    return denied(
      `${account.name}'s route does not speak the judge's protocol`,
    );
  const host = new URL(url).hostname;
  if (host !== profile.destination)
    return denied(
      `${account.name} reaches ${host}, and this host approved only ${profile.destination}`,
    );
  const charge = chargeOf(provider, profile.model);
  if (!charge.ok) return charge;
  const own = provider.provider === OWN_API && provider.protocol === undefined;
  return ok({
    route: {
      account: account.name,
      identity: account.identity,
      provider: provider.provider,
      url,
      scheme: own ? "api-key" : "bearer",
      model: profile.model,
      effort: profile.effort,
      ...charge.value,
    },
    reference: provider.credential,
  });
}

/**
 * The machine file as `readMachineFile` reads it, when it is one this user
 * alone decides. It may lie in a checkout, as a host's own configuration often
 * does. The owner and mode are examined on a descriptor held over the read, the
 * text is read from that descriptor, and the path must name that same, unchanged file afterwards, so nothing that
 * was put in its place in between is believed.
 */
function ownMachineConfig(file: string): Denied<MachineFile> {
  const read = attempt(
    "denied",
    `the machine file ${file} cannot be examined`,
    () => {
      if (statSync(file, { throwIfNoEntry: false }) === undefined)
        return denied(`there is no machine file at ${file}`);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const held = fstatSync(fd, { bigint: true });
        const unsafe = unsafeFile(fstatSync(fd));
        if (unsafe !== null)
          return denied(`the machine file ${file} ${unsafe}`);
        const text = readFileSync(fd, "utf8");
        const after = statSync(file, { bigint: true });
        const same = (
          ["dev", "ino", "uid", "mode", "size", "mtimeNs", "ctimeNs"] as const
        ).every((field) => held[field] === after[field]);
        if (!same)
          return denied(`the machine file ${file} changed while it was read`);
        const config = parseMachineFileText(text, file);
        return config.ok
          ? ok(config.value)
          : denied(`the machine file does not read: ${config.failure.reason}`);
      } finally {
        closeSync(fd);
      }
    },
  );
  return read.ok ? read.value : read;
}

/** The machine file's account of that name. The file names the price, the cap and the command that gives the credential, so it is held to the same owner and mode as the grants. */
function accountOf(
  name: string,
  file: string,
): Denied<{ machine: MachineFile; account: MachineAccount }> {
  const read = ownMachineConfig(file);
  if (!read.ok) return read;
  const machine = read.value;
  const account = machine.accounts.find((one) => one.name === name);
  return account === undefined
    ? denied(`the machine file has no account named ${name}`)
    : ok({ machine, account });
}

/** The procedure's own limits under the grant's, under the ceilings. */
function effectiveLimits(
  granted: Partial<Limits>,
  asked: Partial<Limits>,
): Denied<Limits> {
  const names = Object.fromEntries(
    Object.values(LIMIT_NAMES).map((name) => [name, name]),
  );
  const own = limitsOf(asked, names, "the procedure's limits");
  if (!own.ok) return denied(own.failure.reason);
  const limits: Record<keyof Limits, number> = { ...CEILINGS };
  for (const name of Object.values(LIMIT_NAMES))
    limits[name] = Math.min(
      limits[name],
      granted[name] ?? limits[name],
      own.value[name] ?? limits[name],
    );
  return ok(limits);
}

/**
 * What the host's files allow the request at this moment, or why they deny
 * it. Both files are read from disk at every call.
 */
export function currentAuthority(
  request: AuthorityRequest,
  sources: GrantSources,
): Denied<Authority> {
  const granted = grantFor(request, sources);
  if (!granted.ok) return granted;
  const { instance, profile, providers } = granted.value;
  const limits = effectiveLimits(instance.limits, request.limits);
  if (!limits.ok) return limits;
  const found = accountOf(profile.account, sources.machineFile);
  if (!found.ok) return found;
  const { machine, account } = found.value;
  const refusal = providerRefusal(account, {
    repo: request.repository,
    providers,
  });
  if (refusal !== null) return denied(refusal);
  const reached = routeOf(profile, account);
  if (!reached.ok) return reached;
  const { route, reference } = reached.value;
  const { account: _name, ...bound } = route;
  return ok({
    profile: instance.profile,
    limits: limits.value,
    route,
    binding: digestOf({ ...bound, limits: limits.value, report: "local" }),
    credential: { machine, reference },
  });
}

/**
 * The authority a run was prepared with, read again: `denied` when the host
 * no longer gives it, `route-drift` when what it gives now leads elsewhere or
 * costs another amount.
 */
export function preparedAuthority(
  request: AuthorityRequest,
  sources: GrantSources,
  binding: string,
): Outcome<Authority, "denied" | "route-drift"> {
  const authority = currentAuthority(request, sources);
  if (!authority.ok || authority.value.binding === binding) return authority;
  return failed(
    "route-drift",
    "the route, its price or its limits are no longer the ones this run was prepared with",
  );
}
