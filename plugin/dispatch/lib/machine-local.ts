/** Apply the host's live overrides to a separately validated machine file. */
import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { readHostLocalFile } from "../../shared/host-local-file.ts";
import { ok } from "../../shared/outcome.ts";
import { load } from "../../shared/yaml.ts";
import { accountName } from "./account-fields.ts";
import type { MachineConfig } from "./machine-config.ts";
import { type Checked, invalid } from "./machine-values.ts";
import { listedProviderModel } from "./provider-account.ts";

type Mapping = Record<string, unknown>;
type Parse = (values: unknown) => Checked<MachineConfig>;
type Edit = {
  path: string;
  section: string;
  account?: string;
  key: string;
  value: unknown;
};

const SETTINGS: Record<string, readonly string[]> = {
  accounts: ["max_per_account", "model", "stages"],
  priorities: ["enforce"],
  load: [
    "enforce",
    "memory_free",
    "load_per_core",
    "lock_waiters",
    "validation",
    "disk_free_gb",
  ],
};

function readOverlay(file: string): Checked<Mapping | null> {
  const read = readHostLocalFile(file);
  if (!read.ok) return invalid(read.failure.reason);
  if (read.value === null) return ok(null);
  let value: unknown;
  try {
    value = load(read.value.text) ?? {};
  } catch (error) {
    return invalid(`invalid YAML: ${(error as Error).message.split("\n")[0]}`);
  }
  return isMapping(value) ? ok(value) : invalid("expected a mapping");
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

function overlayEdits(overlay: Mapping, base?: MachineConfig): Checked<Edit[]> {
  const edits: Edit[] = [];
  for (const [section, raw] of Object.entries(overlay)) {
    if (section === "wall_backoff") {
      edits.push({ path: section, section, key: section, value: raw });
    } else if (section === "accounts") {
      if (!isMapping(raw)) return invalid("accounts must be a mapping");
      for (const [account, settings] of Object.entries(raw)) {
        if (base && !base.accounts.some((entry) => entry.name === account))
          return invalid(`accounts.${account} does not name a base account`);
        const added = addEdits(edits, section, settings, account);
        if (!added.ok) return added;
      }
    } else if (Object.hasOwn(SETTINGS, section)) {
      const added = addEdits(edits, section, raw);
      if (!added.ok) return added;
    } else {
      return invalid(`unknown key ${section}`);
    }
  }
  return ok(edits);
}

function applyEdits(
  values: unknown,
  edits: Edit[],
  parse: Parse,
): Checked<MachineConfig> {
  const result = isMapping(values) ? { ...values } : {};
  const accounts: unknown[] = Array.isArray(result.accounts)
    ? [...result.accounts]
    : [];
  for (const { account, section, key, value } of edits) {
    if (account !== undefined) {
      const index = accounts.findIndex((entry) => {
        if (!isMapping(entry)) return false;
        const name = accountName(entry.name, "account");
        return name.ok && name.value === account;
      });
      if (index < 0)
        return invalid(`accounts.${account} does not name a base account`);
      const entry = accounts[index];
      if (!isMapping(entry))
        return invalid(`accounts.${account} does not name a base account`);
      accounts[index] = { ...entry, [key]: value };
      result.accounts = accounts;
    } else if (section === "wall_backoff") {
      result[section] = value;
    } else {
      const base = result[section];
      result[section] = { ...(isMapping(base) ? base : {}), [key]: value };
    }
  }
  const parsed = parse(result);
  if (!parsed.ok) {
    return invalid(
      parsed.failure.reason.replace(
        /accounts\[(\d+)\](?: \([^)]+\))?/g,
        (label, index: string) => {
          const entry: unknown = accounts[Number(index)];
          return isMapping(entry) && typeof entry.name === "string"
            ? `accounts.${entry.name.trim()}`
            : label;
        },
      ),
    );
  }
  for (const edit of edits) {
    if (edit.key !== "model") continue;
    const provider = parsed.value.accounts.find(
      (entry) => entry.name === edit.account,
    )?.provider;
    if (
      provider?.model !== undefined &&
      provider.models !== null &&
      listedProviderModel(provider, provider.model) === undefined
    )
      return invalid(
        `${edit.path} must name a model in the account's models list`,
      );
  }
  return parsed;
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
      return maxPerAccountSource === undefined
        ? account
        : { ...account, maxPerAccountSource };
    }),
  };
}

/** Only validated tuning values are persisted. Readers see a whole old or new snapshot. */
function remember(cache: string, overlay: Mapping | null): string | null {
  const temporary = `${cache}.${randomUUID()}.tmp`;
  try {
    if (overlay === null) {
      unlinkSync(cache);
    } else {
      writeFileSync(temporary, JSON.stringify(overlay), {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, cache);
    }
    return null;
  } catch (error) {
    if (overlay === null && (error as NodeJS.ErrnoException).code === "ENOENT")
      return null;
    try {
      unlinkSync(temporary);
    } catch {
      // The failed write may have left no temporary file.
    }
    return `could not update the last valid settings at ${cache}: ${(error as Error).message}`;
  }
}

function fallback(
  values: unknown,
  base: MachineConfig,
  parse: Parse,
  cache: string,
  local: string,
): MachineConfig {
  const cached = readOverlay(cache);
  if (!cached.ok || cached.value === null) return base;
  const edits = overlayEdits(cached.value);
  if (!edits.ok) return base;
  const source = `${local} (last valid settings)`;
  const all = applyEdits(values, edits.value, parse);
  if (all.ok) return record(all.value, edits.value, source);

  // The machine file can change during fallback. Keep edits that still
  // validate so an obsolete model or removed account cannot release a hold.
  const accepted: Edit[] = [];
  let config = base;
  for (const edit of edits.value) {
    const next = applyEdits(values, [...accepted, edit], parse);
    if (!next.ok) continue;
    accepted.push(edit);
    config = next.value;
  }
  return record(config, accepted, source);
}

function validateOverlay(
  local: string,
  values: unknown,
  base: MachineConfig,
  parse: Parse,
): Checked<{ overlay: Mapping | null; edits: Edit[]; config: MachineConfig }> {
  const overlay = readOverlay(local);
  if (!overlay.ok) return overlay;
  const edits = overlayEdits(overlay.value ?? {}, base);
  if (!edits.ok) return edits;
  const config =
    edits.value.length === 0
      ? ok(base)
      : applyEdits(values, edits.value, parse);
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
): MachineConfig {
  const local = join(dirname(file), "dispatch.local.yaml");
  const cache = `${local}.last-valid.json`;
  const live = validateOverlay(local, values, base, parse);
  if (live.ok) {
    const { config, edits, overlay } = live.value;
    const problem = remember(cache, edits.length === 0 ? null : overlay);
    const effective = record(config, edits, local);
    return problem === null
      ? effective
      : { ...effective, localProblem: `${local}: ${problem}` };
  }
  const config = fallback(values, base, parse, cache, local);
  const source = config.localSources
    ? "last valid local settings where applicable"
    : "machine settings";
  return {
    ...config,
    localProblem: `${local}: ${live.failure.reason}; using ${source}`,
  };
}
