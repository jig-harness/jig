/** Repository pickup policy, with host-local overrides from weights.local.yaml. */
import { readFileSync } from "node:fs";
import { layeredConfig, sourceIn } from "../consumer.ts";
import { isMapping } from "../config-layers.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import { load } from "../yaml.ts";
import type { SnapshotItem } from "./snapshot.ts";
import { weightsFilePath } from "./weights.ts";

export type UnallocatedPolicy =
  | "start"
  | "hold"
  | {
      types?: string[];
      labels?: string[];
      priority?: "urgent" | "high" | "medium" | "low";
    };
export interface StartPolicy {
  unallocated: UnallocatedPolicy;
  holdOtherBugs: boolean;
  objectiveBugs: boolean;
  sources: {
    unallocated: string;
    holdOtherBugs: string;
    objectiveBugs: string;
  };
}

export const DEFAULT_START_POLICY = {
  unallocated: "start",
  holdOtherBugs: false,
  objectiveBugs: false,
  sources: {
    unallocated: "default",
    holdOtherBugs: "default",
    objectiveBugs: "default",
  },
} as const satisfies StartPolicy;

const PRIORITY_LEVELS = ["urgent", "high", "medium", "low"];

function validList(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.every((entry) => typeof entry === "string" && entry.length > 0))
  );
}

function validFilter(
  value: unknown,
): value is Exclude<UnallocatedPolicy, string> {
  if (!isMapping(value)) return false;
  const { types, labels, priority } = value;
  return (
    Object.keys(value).length > 0 &&
    Object.keys(value).every((key) =>
      ["types", "labels", "priority"].includes(key),
    ) &&
    validList(types) &&
    validList(labels) &&
    (priority === undefined ||
      (typeof priority === "string" && PRIORITY_LEVELS.includes(priority)))
  );
}

/** Parse one policy layer. Omitted values remain omitted so layers can override independently. */
export function parseStartPolicy(
  value: unknown,
  source: string,
): Outcome<Partial<StartPolicy>, "invalid"> {
  if (!isMapping(value))
    return failed("invalid", `${source}: start policy must be a mapping`);
  const unknown = Object.keys(value).find(
    (k) => !["unallocated", "hold_bug_other", "objective_bugs"].includes(k),
  );
  if (unknown)
    return failed("invalid", `${source}: unknown start policy key ${unknown}`);
  const out: Partial<StartPolicy> = {};
  if (value.unallocated !== undefined) {
    const u = value.unallocated;
    if (u === "start" || u === "hold") out.unallocated = u;
    else if (validFilter(u)) out.unallocated = u;
    else
      return failed(
        "invalid",
        `${source}: unallocated must be start, hold, or a filter with types, labels and/or priority`,
      );
  }
  if (value.hold_bug_other !== undefined) {
    if (typeof value.hold_bug_other !== "boolean")
      return failed(
        "invalid",
        `${source}: hold_bug_other must be true or false`,
      );
    out.holdOtherBugs = value.hold_bug_other;
  }
  if (value.objective_bugs !== undefined) {
    if (typeof value.objective_bugs !== "boolean")
      return failed(
        "invalid",
        `${source}: objective_bugs must be true or false`,
      );
    out.objectiveBugs = value.objective_bugs;
  }
  return ok(out);
}

/** Why unallocated work cannot start; type or label matches, and the priority floor also applies. */
export function policyReason(
  policy: UnallocatedPolicy,
  item: SnapshotItem,
): string | null {
  if (policy === "start") return null;
  if (policy === "hold") return "unallocated policy is hold";
  if (
    (policy.types || policy.labels) &&
    !(
      policy.types?.some((t) => t.toLowerCase() === item.type?.toLowerCase()) ||
      policy.labels?.some((l) => item.labels.includes(l))
    )
  )
    return "unallocated policy filter does not match its type or labels";
  if (
    policy.priority &&
    (item.priority === null ||
      item.priority > PRIORITY_LEVELS.indexOf(policy.priority) + 1)
  )
    return `unallocated policy requires ${policy.priority} priority or above`;
  return null;
}

/** Resolve repository configuration and host-local overrides; invalid policy fails closed. */
export function readStartPolicy(
  root: string,
  slug: string,
  env: Record<string, string | undefined> = process.env,
  configValues?: Record<string, unknown>,
): Outcome<StartPolicy, "invalid"> {
  const values = configValues ?? layeredConfig(root, env).values;
  const priorities = values.priorities;
  if (priorities !== undefined && !isMapping(priorities))
    return failed("invalid", "priorities: must be a mapping");
  const repo = priorities?.start_policy;
  const sources = { ...DEFAULT_START_POLICY.sources } as StartPolicy["sources"];
  const result: StartPolicy = { ...DEFAULT_START_POLICY, sources };
  const apply = (raw: unknown, source: string): Outcome<true, "invalid"> => {
    if (raw === undefined) return ok(true);
    const parsed = parseStartPolicy(raw, source);
    if (!parsed.ok) return parsed;
    for (const key of [
      "unallocated",
      "holdOtherBugs",
      "objectiveBugs",
    ] as const) {
      if (parsed.value[key] !== undefined) {
        Object.assign(result, { [key]: parsed.value[key] });
        sources[key] = source;
      }
    }
    return ok(true);
  };
  const base = apply(repo, sourceIn(values, "priorities.start_policy"));
  if (!base.ok) return base;
  const file = weightsFilePath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok(result);
    return failed(
      "invalid",
      `${file}: cannot read repository policy: ${String(error)}`,
      error,
    );
  }
  let doc: unknown;
  try {
    doc = load(raw);
  } catch (error) {
    return failed(
      "invalid",
      `${file}: cannot parse repository policy: ${String(error).split("\n")[0]}`,
      error,
    );
  }
  // An absent file and a blank file carry no override.  Any other top-level
  // shape is a malformed weights file, rather than a silent default.
  if (raw.trim() === "") return ok(result);
  if (!isMapping(doc))
    return failed("invalid", `${file}: weights file must be a mapping`);
  if (doc.repositories === undefined) return ok(result);
  if (!isMapping(doc.repositories))
    return failed("invalid", `${file}: repositories must be a mapping`);
  const override = apply(doc.repositories[slug], file);
  return override.ok ? ok(result) : override;
}
