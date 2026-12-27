/** `tracker.ts`'s relation operations: read, record and remove an issue's relations. */
import { UsageError } from "../../../../../../plugin/shared/pickup/cli.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import {
  RELATION_TYPES,
  type RelationType,
  UNRELATE_TYPES,
  type UnrelateType,
} from "../../../../../../plugin/shared/tracker/port.ts";

/** One operation, as `tracker.ts` runs it. */
export interface RelationOperation {
  arity: number;
  takes: string;
  flags?: string[];
  indent?: boolean;
  run: (args: string[], flags: Set<string>) => Promise<unknown>;
  exitOf?: (out: unknown) => number;
}

/** Refuse a relation type outside `allowed`, as a usage error. */
function relationType<T extends string>(
  type: string,
  allowed: readonly T[],
  what: string,
): T {
  if (!(allowed as readonly string[]).includes(type))
    throw new UsageError(`'${type}' is not ${what} (${allowed.join(", ")})`);
  return type as T;
}

export const RELATION_OPERATIONS: Record<string, RelationOperation> = {
  relations: {
    arity: 1,
    takes: "one issue key",
    indent: true,
    run: ([key]) => openTracker().listRelations(key as string),
  },
  relate: {
    arity: 3,
    takes: "an issue key, a relation type and a target key",
    run: async ([key, type, target]) => {
      // Checked first: a mistyped command needs no tracker to be refused.
      const checked = relationType<RelationType>(
        type as string,
        RELATION_TYPES,
        "a relation type",
      );
      await openTracker().relate(key as string, checked, target as string);
      return { issue: key, type, target };
    },
  },
  unrelate: {
    arity: 3,
    takes: "an issue key, a relation type and a target key",
    run: async ([key, type, target]) => {
      const checked = relationType<UnrelateType>(
        type as string,
        UNRELATE_TYPES,
        "a relation unrelate removes",
      );
      const removed = await openTracker().unrelate(
        key as string,
        checked,
        target as string,
      );
      return { issue: key, type, target, removed };
    },
  },
  "migrate-relations": {
    arity: 0,
    takes: "no argument",
    flags: ["--dry-run"],
    indent: true,
    run: async (_args, flags) => {
      const tracker = openTracker();
      if (tracker.migrateRelations === undefined)
        throw new UsageError(
          `the ${tracker.adapter} adapter keeps every relation in the tracker's own, so there is nothing to migrate`,
        );
      return tracker.migrateRelations({ dryRun: flags.has("--dry-run") });
    },
    exitOf: (out) => {
      const report = out as {
        stopped?: unknown;
        unresolved?: unknown[];
        unmarked?: unknown[];
        skipped?: Array<{ reason?: string }>;
      };
      return report.stopped !== undefined ||
        (report.unresolved?.length ?? 0) > 0 ||
        (report.unmarked?.length ?? 0) > 0 ||
        (report.skipped?.some((s) => s.reason === "unverified") ?? false)
        ? 1
        : 0;
    },
  },
};
