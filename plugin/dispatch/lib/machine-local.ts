/** Apply the host's live overrides to a separately validated machine file. */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { tryFileLockSync } from "../../shared/file-lock.ts";
import {
  hostLocalTrackingProblem,
  readHostLocalFile,
} from "../../shared/host-local-file.ts";
import { ok } from "../../shared/outcome.ts";
import { load } from "../../shared/yaml.ts";
import type { MachineConfig } from "./machine-config.ts";
import { type Checked, invalid } from "./machine-values.ts";
import { listedProviderModel } from "./provider-account.ts";
import { WORKER_ROLE_KEYS, WORKERS_KEYS } from "./workers-config.ts";

type Mapping = Record<string, unknown>;
type Parse = (values: unknown) => Checked<MachineConfig>;
type Edit = {
  path: string;
  section: string;
  account: string | undefined;
  role?: string | undefined;
  key: string;
  value: unknown;
};

const SETTINGS: Record<string, readonly string[]> = {
  accounts: [
    "max_per_account",
    "model",
    "context_window",
    "stages",
    "stage_caps",
    "tiers",
    "pass_timeout",
    "escalate_repairs",
    "outside_consumers",
    "reserve",
  ],
  priorities: ["enforce"],
  load: [
    "enforce",
    "memory_free",
    "load_per_core",
    "lock_waiters",
    "validation",
    "disk_free_gb",
  ],
  workers: WORKERS_KEYS,
};

type Overlay = { text: string; settings: Mapping };

const RECHECK_LIVE_SETTINGS = "the live settings changed while they were saved";

function readOverlay(file: string): Checked<Overlay | null> {
  const read = readHostLocalFile(file);
  if (!read.ok) return invalid(read.failure.reason);
  if (read.value === null) return ok(null);
  let value: unknown;
  try {
    value = load(read.value.text) ?? {};
  } catch (error) {
    return invalid(`invalid YAML: ${(error as Error).message.split("\n")[0]}`);
  }
  return isMapping(value)
    ? ok({ text: read.value.text, settings: value })
    : invalid("expected a mapping");
}

function addEdits(
  edits: Edit[],
  section: string,
  raw: unknown,
  account?: string,
): Checked<true> {
  const prefix = account === undefined ? section : `${section}.${account}`;
  if (!isMapping(raw)) return invalid(`${prefix} must be a mapping`);
  for (const [key, value] of Object.entries(raw)) {
    const path = `${prefix}.${key}`;
    if (!SETTINGS[section]?.includes(key))
      return invalid(`unknown key ${path}`);
    if (key === "enforce" && typeof value !== "boolean")
      return invalid(`${path} must be a boolean`);
    if (key === "max_per_account" && value === null)
      return invalid(`${path} must be a non-negative whole number`);
    edits.push({ path, section, account, key, value });
  }
  return ok(true);
}

function addAccounts(
  edits: Edit[],
  raw: unknown,
  base?: MachineConfig,
): Checked<true> {
  if (!isMapping(raw)) return invalid("accounts must be a mapping");
  for (const [account, settings] of Object.entries(raw)) {
    if (base && !base.accounts.some((entry) => entry.name === account))
      return invalid(`accounts.${account} does not name a base account`);
    const added = addEdits(edits, "accounts", settings, account);
    if (!added.ok) return added;
  }
  return ok(true);
}

function addWorkerRoleEdits(
  edits: Edit[],
  role: string,
  entry: unknown,
): Checked<true> {
  const rolePath = `workers.roles.${role}`;
  if (!isMapping(entry)) return invalid(`${rolePath} must be a mapping`);
  if ("account" in entry && "accounts" in entry)
    return invalid(`${rolePath} cannot set both account and accounts`);
  for (const [field, fieldValue] of Object.entries(entry)) {
    const fieldPath = `${rolePath}.${field}`;
    if (!WORKER_ROLE_KEYS.includes(field))
      return invalid(`unknown key ${fieldPath}`);
    edits.push({
      path: fieldPath,
      section: "workers",
      account: undefined,
      role,
      key: field,
      value: fieldValue,
    });
  }
  return ok(true);
}

function addWorkers(edits: Edit[], raw: unknown): Checked<true> {
  if (!isMapping(raw)) return invalid("workers must be a mapping");
  for (const [key, value] of Object.entries(raw)) {
    const path = `workers.${key}`;
    if (!SETTINGS.workers?.includes(key)) return invalid(`unknown key ${path}`);
    if (key !== "roles") {
      edits.push({ path, section: "workers", account: undefined, key, value });
      continue;
    }
    if (!isMapping(value)) return invalid("workers.roles must be a mapping");
    for (const [role, entry] of Object.entries(value)) {
      const added = addWorkerRoleEdits(edits, role, entry);
      if (!added.ok) return added;
    }
  }
  return ok(true);
}

function overlayEdits(overlay: Mapping, base?: MachineConfig): Checked<Edit[]> {
  const edits: Edit[] = [];
  for (const [section, raw] of Object.entries(overlay)) {
    if (section === "wall_backoff") {
      edits.push({
        path: section,
        section,
        account: undefined,
        key: section,
        value: raw,
      });
      continue;
    }
    if (!Object.hasOwn(SETTINGS, section))
      return invalid(`unknown key ${section}`);
    const added =
      section === "accounts"
        ? addAccounts(edits, raw, base)
        : section === "workers"
          ? addWorkers(edits, raw)
          : addEdits(edits, section, raw);
    if (!added.ok) return added;
  }
  return ok(edits);
}

function applyHostEdit(
  result: Mapping,
  { section, role, key, value }: Edit,
): void {
  if (section === "wall_backoff") {
    result[section] = value;
    return;
  }
  const base = isMapping(result[section]) ? { ...result[section] } : {};
  if (section === "workers" && role !== undefined) {
    const roles = isMapping(base.roles) ? { ...base.roles } : {};
    const entry = isMapping(roles[role]) ? { ...roles[role] } : {};
    if (key === "account") delete entry.accounts;
    if (key === "accounts") delete entry.account;
    entry[key] = value;
    roles[role] = entry;
    base.roles = roles;
    result.workers = base;
    return;
  }
  result[section] = { ...base, [key]: value };
}

function accountLabels(reason: string, base: MachineConfig): string {
  return reason.replace(
    /accounts\[(\d+)\](?: \([^)]+\))?/g,
    (label, index: string) => {
      const account = base.accounts[Number(index)];
      return account ? `accounts.${account.name}` : label;
    },
  );
}

function modelProblem(edits: Edit[], config: MachineConfig): string | null {
  for (const { key, account, path } of edits) {
    if (key !== "model") continue;
    const provider = config.accounts.find(
      (entry) => entry.name === account,
    )?.provider;
    if (provider?.model === undefined || provider.models === null) continue;
    if (listedProviderModel(provider, provider.model) === undefined)
      return `${path} must name a model in the account's models list`;
  }
  return null;
}

/**
 * The accounts whose ceiling the local file sets while their stage caps come
 * from the machine file: a lower local ceiling bounds those caps rather than
 * refusing the file, so shedding load never drops the other overrides.
 */
function loweredCeilings(edits: Edit[], base: MachineConfig): number[] {
  const caps = new Set(
    edits.filter((e) => e.key === "stage_caps").map((e) => e.account),
  );
  return edits
    .filter((e) => e.key === "max_per_account" && !caps.has(e.account))
    .map((e) => base.accounts.findIndex((entry) => entry.name === e.account))
    .filter((index) => index >= 0);
}

/** An account entry whose stage caps above its ceiling are lowered to it. */
function capsWithinCeiling(entry: Mapping): Mapping {
  const max = entry.max_per_account;
  const caps = entry.stage_caps;
  if (typeof max !== "number" || max <= 0 || !isMapping(caps)) return entry;
  return {
    ...entry,
    stage_caps: Object.fromEntries(
      Object.entries(caps).map(([stage, cap]) => [
        stage,
        typeof cap === "number" && cap > max ? max : cap,
      ]),
    ),
  };
}

/** Apply one account edit to the working account list; a message when it names no base account. */
function applyAccountEdit(
  result: Mapping,
  accounts: Mapping[],
  edit: Edit,
  base: MachineConfig,
): string | null {
  const index = base.accounts.findIndex((entry) => entry.name === edit.account);
  if (index < 0) return `accounts.${edit.account} does not name a base account`;
  accounts[index] = { ...accounts[index], [edit.key]: edit.value };
  result.accounts = accounts;
  return null;
}

function applyEdits(
  values: unknown,
  edits: Edit[],
  base: MachineConfig,
  parse: Parse,
): Checked<MachineConfig> {
  const result = isMapping(values) ? { ...values } : {};
  const accounts: Mapping[] = Array.isArray(result.accounts)
    ? [...result.accounts]
    : [];
  for (const edit of edits) {
    if (edit.account === undefined) {
      applyHostEdit(result, edit);
      continue;
    }
    const failure = applyAccountEdit(result, accounts, edit, base);
    if (failure !== null) return invalid(failure);
  }
  for (const index of loweredCeilings(edits, base))
    accounts[index] = capsWithinCeiling(accounts[index] ?? {});
  const parsed = parse(result);
  if (!parsed.ok) return invalid(accountLabels(parsed.failure.reason, base));
  const problem = modelProblem(edits, parsed.value);
  return problem === null ? parsed : invalid(problem);
}

function record(
  config: MachineConfig,
  edits: Edit[],
  source: string,
): MachineConfig {
  if (edits.length === 0) return config;
  const localSources = Object.fromEntries(
    edits.map(({ path }) => [path, source]),
  );
  const localValues = Object.fromEntries(
    edits.map(({ path, key, value }) => [
      path,
      key === "wall_backoff" && value === null
        ? `${config.wallBackoffMs}ms`
        : value,
    ]),
  );
  return {
    ...config,
    localSources,
    localValues,
    accounts: config.accounts.map((account) => {
      const maxPerAccountSource =
        localSources[`accounts.${account.name}.max_per_account`];
      const stageCapsSource =
        localSources[`accounts.${account.name}.stage_caps`];
      return {
        ...account,
        ...(maxPerAccountSource === undefined ? {} : { maxPerAccountSource }),
        ...(stageCapsSource === undefined ? {} : { stageCapsSource }),
      };
    }),
  };
}

/** Publish the validated source under the lock, provided it still matches the live file. */
function publish(
  local: string,
  cache: string,
  overlay: Overlay | null,
  clear: boolean,
): string | null {
  const current = readHostLocalFile(local);
  if (!current.ok) return current.failure.reason;
  if (current.value?.text !== overlay?.text) return RECHECK_LIVE_SETTINGS;
  const previous = readHostLocalFile(cache);
  if (!previous.ok) return previous.failure.reason;
  const settings = clear ? null : JSON.stringify(overlay?.settings);
  if (previous.value !== null || settings !== null) {
    const written = writeSnapshot(cache, previous.value?.text, settings);
    if (written !== null) return written;
  }
  return reopenAdmission(local, cache, overlay);
}

function writeSnapshot(
  cache: string,
  previous: string | undefined,
  settings: string | null,
): string | null {
  if (previous === settings) return null;
  const tracked = hostLocalTrackingProblem(cache);
  if (tracked !== null) return tracked;
  if (settings === null) {
    unlinkSync(cache);
    return null;
  }
  const temporary = `${cache}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, settings, { mode: 0o600, flag: "wx" });
    renameSync(temporary, cache);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return null;
}

/**
 * Remove the closure marker once the snapshot holds the live settings. Runs
 * under the snapshot lock; a reader that could not take the lock may write
 * the marker at any moment, so the live file is read again after the
 * removal and the marker restored when it no longer matches what was saved.
 */
export function reopenAdmission(
  local: string,
  cache: string,
  overlay: Overlay | null,
): string | null {
  const marker = admissionMarker(cache);
  if (!admissionClosed(cache)) return null;
  const kept = markerProblem(marker);
  if (kept !== null) return kept;
  unlinkSync(marker);
  const after = readHostLocalFile(local);
  if (after.ok && after.value?.text === overlay?.text) return null;
  const restored = markAdmissionClosed(cache);
  return restored === null
    ? RECHECK_LIVE_SETTINGS
    : `${marker}: could not restore admission closure: ${restored}`;
}
/** Never let a reader that saw older settings replace a newer snapshot. */
function remember(
  local: string,
  cache: string,
  overlay: Overlay | null,
  clear: boolean,
): string | null {
  if (clear && !existsSync(cache) && !admissionClosed(cache)) return null;
  const deadline = performance.now() + 2000;
  try {
    const root = realpathSync(dirname(cache));
    const key = join(root, basename(cache));
    do {
      const saved = tryFileLockSync(
        key,
        () => {
          let problem: string | null;
          try {
            problem = publish(local, cache, overlay, clear);
          } catch (error) {
            problem = (error as Error).message;
          }
          // A reader that observes an invalid live file must never recover an
          // older snapshot after this publication attempt releases the lock.
          // Record the closure while the snapshot lock still excludes it.
          if (problem !== null && problem !== RECHECK_LIVE_SETTINGS)
            markAdmissionClosed(cache);
          return problem;
        },
        {
          root,
          name: "dispatch-local-settings",
        },
      );
      if (saved !== null) return saved.value;
      Bun.sleepSync(25);
    } while (performance.now() < deadline);
    return `could not lock the last valid settings at ${cache}`;
  } catch (error) {
    return `could not update the last valid settings at ${cache}: ${(error as Error).message}`;
  }
}

/** A reader that cannot recover a durable local snapshot must not admit work. */
function closeAdmission(base: MachineConfig, source: string): MachineConfig {
  const localSources = { ...(base.localSources ?? {}) };
  const localValues = { ...(base.localValues ?? {}) };
  const accounts = base.accounts.map((account) => {
    const path = `accounts.${account.name}.max_per_account`;
    localSources[path] = source;
    localValues[path] = 0;
    return { ...account, maxPerAccount: 0, maxPerAccountSource: source };
  });
  return { ...base, accounts, localSources, localValues };
}

function admissionMarker(cache: string): string {
  return `${cache}.admission-closed`;
}

/** Any entry at the marker's name closes admission, a dangling link included. */
function admissionClosed(cache: string): boolean {
  return (
    lstatSync(admissionMarker(cache), { throwIfNoEntry: false }) !== undefined
  );
}

/**
 * Create the marker without following a link or truncating anything: an
 * existing entry at its name already closes admission and is left as it is.
 */
function markAdmissionClosed(cache: string): string | null {
  try {
    closeSync(
      openSync(
        admissionMarker(cache),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      ),
    );
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST"
      ? null
      : (error as Error).message;
  }
}

/** Why the entry at the marker's name is not a marker this reader may remove. */
function markerProblem(marker: string): string | null {
  const stats = lstatSync(marker);
  if (!stats.isFile() || stats.size !== 0)
    return `${marker} is not an empty regular file; admission stays closed until it is removed`;
  const tracked = hostLocalTrackingProblem(marker);
  return tracked === null
    ? null
    : `${tracked}; admission stays closed until it is removed`;
}

function fallback(
  values: unknown,
  base: MachineConfig,
  parse: Parse,
  cache: string,
  local: string,
  closeWhenMissing = false,
): { config: MachineConfig; problems: string[] } {
  const marker = admissionMarker(cache);
  try {
    const root = realpathSync(dirname(cache));
    const key = join(root, basename(cache));
    const locked = tryFileLockSync(
      key,
      () =>
        fallbackUnlocked(values, base, parse, cache, local, closeWhenMissing),
      { root, name: "dispatch-local-settings" },
    );
    if (locked !== null) return locked.value;
  } catch (error) {
    return {
      config: closeAdmission(base, `${marker} (admission closed)`),
      problems: [
        `${cache}: could not coordinate saved settings: ${(error as Error).message}; admission closed`,
      ],
    };
  }
  return {
    config: closeAdmission(base, `${marker} (admission closed)`),
    problems: [`${cache}: settings publication in progress; admission closed`],
  };
}

/** Saved edits grouped so one account's edits stand or fall together, since a cap and a ceiling depend on each other; host edits go one by one. */
function editBatches(edits: Edit[]): Edit[][] {
  const groups = new Map<string, Edit[]>();
  const host: Edit[][] = [];
  for (const edit of edits) {
    if (edit.account === undefined) {
      host.push([edit]);
      continue;
    }
    groups.set(edit.account, [...(groups.get(edit.account) ?? []), edit]);
  }
  return [...groups.values(), ...host];
}

type Retained = { config: MachineConfig; accepted: Edit[]; problems: string[] };

/** A failed batch without the one edit whose loss lets the rest stand together. */
function withoutOneEdit(
  values: unknown,
  accepted: Edit[],
  batch: Edit[],
  base: MachineConfig,
  parse: Parse,
): { dropped: Edit; kept: Edit[]; config: MachineConfig } | null {
  if (batch.length < 2) return null;
  for (const [index, dropped] of batch.entries()) {
    const kept = batch.filter((_, other) => other !== index);
    const trial = applyEdits(values, [...accepted, ...kept], base, parse);
    if (trial.ok) return { dropped, kept, config: trial.value };
  }
  return null;
}

/** Retain what a failed batch can: its dependent edits minus one, else edit by edit. */
function retainBatch(
  values: unknown,
  batch: Edit[],
  reason: string,
  into: Retained,
  base: MachineConfig,
  parse: Parse,
): void {
  const lean = withoutOneEdit(values, into.accepted, batch, base, parse);
  if (lean) {
    into.problems.push(`saved setting ${lean.dropped.path}: ${reason}`);
    into.accepted.push(...lean.kept);
    into.config = lean.config;
    return;
  }
  for (const edit of batch) {
    const single = applyEdits(values, [...into.accepted, edit], base, parse);
    if (single.ok) {
      into.accepted.push(edit);
      into.config = single.value;
    } else {
      into.problems.push(
        `saved setting ${edit.path}: ${single.failure.reason}`,
      );
    }
  }
}

/** Retain every saved edit the current machine file still permits. */
function retainEdits(
  values: unknown,
  edits: Edit[],
  base: MachineConfig,
  parse: Parse,
): Retained {
  const out: Retained = { config: base, accepted: [], problems: [] };
  for (const batch of editBatches(edits)) {
    const next = applyEdits(values, [...out.accepted, ...batch], base, parse);
    if (next.ok) {
      out.accepted.push(...batch);
      out.config = next.value;
    } else {
      retainBatch(values, batch, next.failure.reason, out, base, parse);
    }
  }
  return out;
}

function fallbackUnlocked(
  values: unknown,
  base: MachineConfig,
  parse: Parse,
  cache: string,
  local: string,
  closeWhenMissing = false,
): { config: MachineConfig; problems: string[] } {
  const marker = admissionMarker(cache);
  if (admissionClosed(cache))
    return {
      config: closeAdmission(base, `${marker} (admission closed)`),
      problems: [
        `${marker}: settings publication previously failed; admission closed`,
      ],
    };
  const cached = readOverlay(cache);
  if (!cached.ok)
    return {
      config: closeAdmission(base, `${cache} (admission closed)`),
      problems: [`${cache}: ${cached.failure.reason}; admission closed`],
    };
  if (cached.value === null)
    return closeWhenMissing
      ? {
          config: closeAdmission(base, `${cache} (admission closed)`),
          problems: [`${cache}: no saved settings; admission closed`],
        }
      : { config: base, problems: [] };
  const edits = overlayEdits(cached.value.settings);
  if (!edits.ok)
    return {
      config: closeAdmission(base, `${cache} (admission closed)`),
      problems: [`${cache}: ${edits.failure.reason}; admission closed`],
    };
  const source = `${local} (last valid settings)`;
  const all = applyEdits(values, edits.value, base, parse);
  if (all.ok)
    return { config: record(all.value, edits.value, source), problems: [] };

  const kept = retainEdits(values, edits.value, base, parse);
  return {
    config: record(kept.config, kept.accepted, source),
    problems: kept.problems,
  };
}

function validateOverlay(
  local: string,
  values: unknown,
  base: MachineConfig,
  parse: Parse,
): Checked<{ overlay: Overlay | null; edits: Edit[]; config: MachineConfig }> {
  const overlay = readOverlay(local);
  if (!overlay.ok) return overlay;
  const edits = overlayEdits(overlay.value?.settings ?? {}, base);
  if (!edits.ok) return edits;
  const config =
    edits.value.length === 0
      ? ok(base)
      : applyEdits(values, edits.value, base, parse);
  if (!config.ok) return config;
  return ok({
    overlay: overlay.value,
    edits: edits.value,
    config: config.value,
  });
}

export function readMachineLocal(
  values: unknown,
  base: MachineConfig,
  file: string,
  parse: Parse,
  attempts = 0,
): MachineConfig {
  const local = join(dirname(file), "dispatch.local.yaml");
  const cache = `${local}.last-valid.json`;
  const live = validateOverlay(local, values, base, parse);
  if (live.ok) {
    const { config, edits, overlay } = live.value;
    const problem = remember(local, cache, overlay, edits.length === 0);
    if (problem === RECHECK_LIVE_SETTINGS) {
      if (attempts < 1)
        return readMachineLocal(values, base, file, parse, attempts + 1);
      const saved = fallback(values, base, parse, cache, local, true);
      return {
        ...saved.config,
        localProblem: [
          `${local}: ${RECHECK_LIVE_SETTINGS}; using ${
            saved.config.localSources
              ? "last valid local settings where applicable"
              : "machine settings"
          }`,
          ...saved.problems,
        ].join("; "),
      };
    }
    const effective = record(config, edits, local);
    if (problem === null) return effective;
    const markerProblem = markAdmissionClosed(cache);
    return {
      ...closeAdmission(
        effective,
        `${admissionMarker(cache)} (admission closed)`,
      ),
      localProblem: [
        `${local}: ${problem}; admission closed`,
        ...(markerProblem === null
          ? []
          : [
              `${admissionMarker(cache)}: could not record admission closure (${markerProblem}); until these settings are saved, an invalid local file falls back to the last saved settings`,
            ]),
      ].join("; "),
    };
  }
  const { config, problems } = fallback(values, base, parse, cache, local);
  const source = config.localSources
    ? "last valid local settings where applicable"
    : "machine settings";
  return {
    ...config,
    localProblem: [
      `${local}: ${live.failure.reason}; using ${source}`,
      ...problems,
    ].join("; "),
  };
}
