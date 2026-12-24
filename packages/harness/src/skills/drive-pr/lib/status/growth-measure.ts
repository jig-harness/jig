/**
 * Measure a pull request's net diff at one head by the size budget's own
 * rule, the one `do-item pr-plan` opened it under: renames detected, and the
 * exclusions its base commit declares, never the driven checkout's.
 */
import type { UncountedRule } from "../../../../../../../plugin/shared/drive/change-size.ts";
import { numstatZArgs } from "../../../../../../../plugin/shared/drive/change-size.ts";
import {
  git,
  gitIdentityEnv,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import type { ReadTimeout } from "../../../../shared/base-file.ts";
import { readCommitUncountedRules } from "../../../../shared/size-rules.ts";
import { measureTree, type TreeStats } from "./growth.ts";

/** One base to measure heads against, with the exclusions it declares. */
export interface MeasuredBase {
  root: string;
  base: string;
  rules: readonly UncountedRule[];
  timeout: ReadTimeout;
}

/** Read `base`'s exclusions, or return `null` when they cannot be read in full. */
export async function readMeasuredBase(
  root: string,
  base: string,
  timeout: ReadTimeout,
  note: (warning: string) => void,
): Promise<MeasuredBase | null> {
  if (timeout() <= 0) return null;
  const warnings: string[] = [];
  const rules = await readCommitUncountedRules(
    root,
    base,
    base,
    warnings,
    timeout,
  );
  for (const warning of warnings) note(warning);
  if (warnings.length > 0) return null;
  return { root, base, rules, timeout };
}

/** The size of `head` against `from`'s base, or `null` when it cannot be measured. */
export async function measureHead(
  from: MeasuredBase,
  head: string,
): Promise<TreeStats | null> {
  const timeoutSec = from.timeout();
  if (timeoutSec <= 0) return null;
  const res = await git(numstatZArgs(`${from.base}...${head}`), {
    cwd: from.root,
    env: gitIdentityEnv(),
    timeoutSec,
  });
  return res.code === 0 ? measureTree(res.stdout, from.rules) : null;
}
