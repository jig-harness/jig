/**
 * The size policy `do-item` applies when it plans a pull request: the budget,
 * ranges and exclusion declarations (`shared/size-rules.ts`) are read from the
 * pinned base commit (never from the working checkout), so a proposed edit
 * cannot exempt its own authored lines or raise its own budget.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  isMapping,
  OVERLAY_RELPATH,
} from "../../../../../../plugin/shared/config-layers.ts";
import type { UncountedRule } from "../../../../../../plugin/shared/drive/change-size.ts";
import {
  parseSizeBudget,
  parseSizePolicy,
  type SizePolicy,
} from "../../../../../../plugin/shared/drive/pr-policy.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";
import {
  OVERLAY_MAX_BYTES,
  readBaseFile,
  resolvePinnedBase,
} from "../../../shared/base-file.ts";
import {
  builtInRules,
  readGeneratedRules,
} from "../../../shared/size-rules.ts";

export { readCommitUncountedRules } from "../../../shared/size-rules.ts";
export {
  measureChange,
  measureChangeZ,
  numstatZArgs,
  type Uncounted,
  type UncountedRule,
  uncountedNote,
} from "../../../../../../plugin/shared/drive/change-size.ts";

export interface BaseSizeContext {
  rules: UncountedRule[];
  policy: SizePolicy;
  /** Non-null when `.config/jig.yaml` existed and parsed at the pinned base commit. */
  baseCommit: string | null;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function operatorOverlayPolicy(
  root: string,
  fallback: SizePolicy,
  warnings: string[],
): SizePolicy {
  const explicit = process.env.JIG_OVERLAY;
  if (
    explicit !== undefined &&
    explicit.trim() !== "" &&
    !isInsideRoot(root, explicit)
  )
    return fallback;
  if (fallback.sizeBudget !== null || fallback.sizeRanges.length > 0)
    warnings.push(
      `${OVERLAY_RELPATH} was absent on the base commit; working-checkout size settings were ignored`,
    );
  return { sizeBudget: null, sizeRanges: [] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The base commit's size policy. The budget is validated apart from the
 * ranges, which only warn: invalid ranges never lift a valid budget.
 */
function basePolicy(
  overlay: Record<string, unknown>,
  baseLabel: string,
  warnings: string[],
): SizePolicy {
  let sizeBudget: number | null;
  try {
    sizeBudget = parseSizeBudget(overlay);
  } catch (error) {
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} has invalid size settings (${errorText(error)}); size budget ignored`,
    );
    return { sizeBudget: null, sizeRanges: [] };
  }
  try {
    return parseSizePolicy(overlay);
  } catch (error) {
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} has invalid size ranges (${errorText(error)}); size ranges ignored`,
    );
    return { sizeBudget, sizeRanges: [] };
  }
}

/**
 * Reads the size budget, expected ranges, and generated-path exclusions from a
 * pinned base commit (`refs/remotes/<remote>/<base>`), never from the working
 * checkout. Built-in lockfile, vendored, and audit-record exclusions always
 * apply. When the base commit has no `.config/jig.yaml`, an explicit
 * `JIG_OVERLAY` outside the checkout still supplies the fallback size policy;
 * working-checkout edits cannot exempt paths or raise the budget.
 */
export async function readBaseSizeContext(
  root: string,
  remote: string,
  base: string,
  fallback: SizePolicy,
  warnings: string[],
): Promise<BaseSizeContext> {
  const builtIn = builtInRules();
  const resolved = await resolvePinnedBase(root, remote, base);
  const baseLabel = `${remote}/${base}`;
  if ("error" in resolved) {
    warnings.push(
      `could not pin ${baseLabel} for size rules; applying built-in exclusions only`,
    );
    return {
      rules: builtIn,
      policy: operatorOverlayPolicy(root, fallback, warnings),
      baseCommit: null,
    };
  }
  const baseCommit = resolved.sha;
  const overlayFile = await readBaseFile(
    root,
    baseCommit,
    OVERLAY_RELPATH,
    OVERLAY_MAX_BYTES,
  );
  if (overlayFile.status === "missing")
    return {
      rules: builtIn,
      policy: operatorOverlayPolicy(root, fallback, warnings),
      baseCommit,
    };
  if (overlayFile.status === "refused") {
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} could not be read for size rules: ${overlayFile.reason}; applying built-in exclusions only`,
    );
    return {
      rules: builtIn,
      policy: { sizeBudget: null, sizeRanges: [] },
      baseCommit,
    };
  }
  let baseOverlay: Record<string, unknown>;
  try {
    const parsed = load(overlayFile.content);
    baseOverlay = isMapping(parsed) ? parsed : {};
  } catch (error) {
    swallow(error, "unparseable base .config/jig.yaml declares no size rules");
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} is not valid YAML; applying built-in exclusions only`,
    );
    return {
      rules: builtIn,
      policy: { sizeBudget: null, sizeRanges: [] },
      baseCommit,
    };
  }
  const generated = await readGeneratedRules(
    root,
    baseCommit,
    baseLabel,
    baseOverlay,
    warnings,
  );
  return {
    rules: [...builtIn, ...generated],
    policy: basePolicy(baseOverlay, baseLabel, warnings),
    baseCommit,
  };
}
