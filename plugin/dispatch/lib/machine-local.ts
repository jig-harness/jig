/** Read and merge the host's live dispatch settings. */
import { dirname, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { readHostLocalFile } from "../../shared/host-local-file.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { load } from "../../shared/yaml.ts";
import { accountName } from "./account-fields.ts";

type Mapping = Record<string, unknown>;
type Sources = Record<string, string>;
type Checked<T> = Outcome<T, "invalid">;
type Merged = { values: unknown; sources: Sources };

function readOverlay(
  local: string,
): Outcome<Mapping, "invalid" | "unreadable"> {
  const read = readHostLocalFile(local);
  if (!read.ok) return failed("invalid", read.failure.reason);
  if (read.value === null) return ok({});
  let value: unknown;
  try {
    value = load(read.value.text) ?? {};
  } catch (error) {
    return failed(
      "unreadable",
      `${local} is not YAML: ${(error as Error).message.split("\n")[0]}`,
      error,
    );
  }
  return isMapping(value)
    ? ok(value)
    : failed("invalid", `${local}: expected a mapping`);
}

function applyAccount(
  account: Mapping,
  override: unknown,
  prefix: string,
  local: string,
  sources: Sources,
): Checked<Mapping> {
  if (!isMapping(override))
    return failed("invalid", `${local}: ${prefix} must be a mapping`);
  const stray = Object.keys(override).find((key) => key !== "max_per_account");
  if (stray !== undefined)
    return failed("invalid", `${local}: unknown key ${prefix}.${stray}`);
  if (!Object.hasOwn(override, "max_per_account")) return ok(account);
  const cap = override.max_per_account;
  const key = `${prefix}.max_per_account`;
  if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)
    return failed(
      "invalid",
      `${local}: ${key} must be a non-negative whole number`,
    );
  sources[key] = local;
  return ok({ ...account, max_per_account: cap });
}

function applyAccounts(
  base: unknown,
  overrides: Mapping,
  local: string,
  sources: Sources,
): Checked<unknown> {
  if (Object.keys(overrides).length === 0) return ok(base);
  const accounts: unknown[] = Array.isArray(base) ? [...base] : [];
  for (const [name, override] of Object.entries(overrides)) {
    const prefix = `accounts.${name}`;
    const index = accounts.findIndex((account) => {
      if (!isMapping(account)) return false;
      const parsed = accountName(account.name, "account");
      return parsed.ok && parsed.value === name;
    });
    const account = accounts[index];
    if (!isMapping(account))
      return failed(
        "invalid",
        `${local}: ${prefix} does not name a base account`,
      );
    const changed = applyAccount(account, override, prefix, local, sources);
    if (!changed.ok) return changed;
    accounts[index] = changed.value;
  }
  return ok(accounts);
}

function settingProblem(
  section: string,
  key: string,
  value: unknown,
): string | null {
  const field = `${section}.${key}`;
  if (key === "enforce")
    return typeof value === "boolean" ? null : `${field} must be a boolean`;
  if (section !== "load" || key !== "load_per_core")
    return `unknown key ${field}`;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? null
    : `${field} must be a positive number`;
}

function applySettings(
  base: unknown,
  overrides: Mapping,
  section: string,
  file: string,
  local: string,
  sources: Sources,
): Checked<unknown> {
  if (Object.keys(overrides).length === 0) return ok(base);
  const settings = base ?? {};
  if (!isMapping(settings))
    return failed("invalid", `${file}: ${section} must be a mapping`);
  for (const [key, value] of Object.entries(overrides)) {
    const problem = settingProblem(section, key, value);
    if (problem !== null) return failed("invalid", `${local}: ${problem}`);
    sources[`${section}.${key}`] = local;
  }
  return ok({ ...settings, ...overrides });
}

export function mergeMachineLocal(
  values: unknown,
  file: string,
): Outcome<Merged, "invalid" | "unreadable"> {
  const local = join(dirname(file), "dispatch.local.yaml");
  const overlay = readOverlay(local);
  if (!overlay.ok) return overlay;
  const base = values ?? {};
  const sources: Sources = {};
  if (!isMapping(base)) return ok({ values, sources });
  const result = { ...base };
  for (const [section, raw] of Object.entries(overlay.value)) {
    if (
      section !== "accounts" &&
      section !== "priorities" &&
      section !== "load"
    )
      return failed("invalid", `${local}: unknown key ${section}`);
    if (!isMapping(raw))
      return failed("invalid", `${local}: ${section} must be a mapping`);
    const changed =
      section === "accounts"
        ? applyAccounts(base.accounts, raw, local, sources)
        : applySettings(base[section], raw, section, file, local, sources);
    if (!changed.ok) return changed;
    result[section] = changed.value;
  }
  return ok({ values: result, sources });
}
