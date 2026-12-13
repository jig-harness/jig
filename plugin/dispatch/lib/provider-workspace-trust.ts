/**
 * Provision workspace trust inside a claimed Claude Code provider-account
 * profile (`$CLAUDE_CONFIG_DIR/.claude.json`) so headless passes honour the
 * repository's tracked `.claude/settings.json` without an interactive trust
 * prompt.
 *
 * Only Jig-owned directories (`isOwnedAccountDirectory`) are touched. Writes
 * serialize per profile (`acquireProfileLock`), skip writes when already
 * trusted, and fail closed on symlinks, malformed JSON, or a profile that
 * would need an in-place update. Claude Code can write this file without
 * participating in Jig's lock, and POSIX has no conditional replacement that
 * would make a read-modify-write safe against that writer.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { WorkspaceTrustMode } from "../../shared/agent-harness/port.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { acquireProfileLock } from "./provider-profile-lock.ts";
import {
  isOwnedAccountDirectory,
  readProfileText,
  writeProviderPinFiles,
} from "./provider-transcripts.ts";

const CLAUDE_JSON_REL = ".claude.json";
const LOCK_REL = ".jig-provider-trust.lock";

type TrustOutcome<T> = Outcome<T, "trust">;

function fail(reason: string, cause?: unknown): TrustOutcome<never> {
  return failed("trust", reason, cause);
}

/** Resolve and deduplicate absolute project paths, including realpath targets when symlinks resolve elsewhere. */
function canonicalTrustPaths(paths: readonly string[]): TrustOutcome<string[]> {
  if (paths.length === 0)
    return fail("workspace trust requires at least one workspace path");
  const out = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.trim() === "" || !isAbsolute(raw))
      return fail(
        `workspace trust path must be a non-empty absolute path: ${JSON.stringify(raw)}`,
      );
    const normalized = resolve(raw);
    out.add(normalized);
    const real = attempt(
      "trust",
      `workspace trust path ${normalized} could not be resolved`,
      () => realpathSync(normalized),
    );
    if (real.ok) {
      out.add(real.value);
    } else if (errnoCode(real.failure.cause) === "ENOENT") {
      swallow(
        real.failure.cause,
        "workspace trust path does not exist yet; trusting unresolved path only",
      );
    } else {
      return real;
    }
  }
  return ok([...out]);
}

interface PlannedTrustWrite {
  content: string;
  expected: string | null;
}

interface ExistingClaudeJson {
  base: Record<string, unknown>;
  expected: string | null;
}

function readClaudeJsonObject(root: string): TrustOutcome<ExistingClaudeJson> {
  const existing = readProfileText(root, CLAUDE_JSON_REL);
  if (!existing.ok)
    return fail(existing.failure.reason, existing.failure.cause);
  if (existing.value === null) return ok({ base: {}, expected: null });
  const raw = existing.value;
  const parsed = attempt(
    "trust",
    `${CLAUDE_JSON_REL} in the claimed profile is not valid JSON`,
    () => JSON.parse(raw) as unknown,
  );
  if (!parsed.ok) return parsed;
  if (!isMapping(parsed.value))
    return fail(
      `${CLAUDE_JSON_REL} in the claimed profile is not a JSON object`,
    );
  return ok({ base: parsed.value, expected: raw });
}

function mergeTrustedProjects(
  rawProjects: unknown,
  trustPaths: readonly string[],
): TrustOutcome<Record<string, unknown> | null> {
  if (rawProjects !== undefined && !isMapping(rawProjects))
    return fail(
      `${CLAUDE_JSON_REL} in the claimed profile has a non-object projects field`,
    );
  const existingProjects = isMapping(rawProjects) ? rawProjects : {};
  const nextProjects: Record<string, unknown> = { ...existingProjects };
  let changed = false;
  for (const projectPath of trustPaths) {
    const current = Object.hasOwn(existingProjects, projectPath)
      ? existingProjects[projectPath]
      : undefined;
    if (current !== undefined && !isMapping(current))
      return fail(
        `${CLAUDE_JSON_REL} in the claimed profile has a non-object project entry for ${projectPath}`,
      );
    if (isMapping(current) && current.hasTrustDialogAccepted === true) continue;
    nextProjects[projectPath] = {
      ...(current ?? {}),
      hasTrustDialogAccepted: true,
    };
    changed = true;
  }
  return ok(changed ? nextProjects : null);
}

function planClaudeTrust(
  root: string,
  trustPaths: readonly string[],
): TrustOutcome<PlannedTrustWrite | null> {
  const existing = readClaudeJsonObject(root);
  if (!existing.ok) return existing;
  const merged = mergeTrustedProjects(existing.value.base.projects, trustPaths);
  if (!merged.ok) return merged;
  if (merged.value === null) return ok(null);
  const next = { ...existing.value.base, projects: merged.value };
  return ok({
    content: `${JSON.stringify(next, null, 2)}\n`,
    expected: existing.value.expected,
  });
}

function provisionPlanned(
  root: string,
  trustPaths: readonly string[],
): TrustOutcome<void> {
  const plan = planClaudeTrust(root, trustPaths);
  if (!plan.ok) return plan;
  if (plan.value === null) return ok(undefined);
  if (plan.value.expected !== null)
    return fail(
      `${CLAUDE_JSON_REL} in the claimed profile needs workspace trust entries but Jig will not replace an existing Claude Code profile; provision the paths before the profile is first used`,
    );
  const written = writeProviderPinFiles(
    root,
    { [CLAUDE_JSON_REL]: plan.value.content },
    false,
    { [CLAUDE_JSON_REL]: null },
  );
  if (written.ok) return ok(undefined);
  if (written.failure.code === "pin-write-conflict")
    return fail(
      `${CLAUDE_JSON_REL} in the claimed profile was created while Jig provisioned workspace trust; the file was left as it is`,
    );
  return fail(written.failure.reason, written.failure.cause);
}

/**
 * Provision workspace trust for `paths` in a claimed Claude Code provider
 * profile (`configDir`). Serialized per profile; it creates a missing profile
 * exclusively, skips writes when every path is trusted, and otherwise fails
 * closed rather than replacing a file Claude Code may write concurrently.
 */
export function provisionClaudeWorkspaceTrust(
  configDir: string,
  paths: readonly string[],
): TrustOutcome<void> {
  if (!isOwnedAccountDirectory(configDir))
    return fail("the provider profile directory is not Jig-owned");
  const resolvedPaths = canonicalTrustPaths(paths);
  if (!resolvedPaths.ok) return resolvedPaths;
  const root = resolve(configDir);
  const lock = acquireProfileLock(root, LOCK_REL);
  if (!lock.ok) return fail(lock.failure.reason, lock.failure.cause);
  try {
    return provisionPlanned(root, resolvedPaths.value);
  } finally {
    lock.value();
  }
}

/** Provision workspace trust in a claimed provider profile according to the harness's declared mode. */
export function provisionWorkspaceTrust(
  configDir: string,
  mode: WorkspaceTrustMode,
  paths: readonly string[],
): TrustOutcome<void> {
  switch (mode) {
    case "claude-json":
      return provisionClaudeWorkspaceTrust(configDir, paths);
  }
}
