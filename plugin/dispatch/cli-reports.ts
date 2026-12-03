/**
 * The command lines of `jig dispatch`'s read-only reports over this host's
 * history: the sweep count (`sweeps-command.ts`) and the capacity report
 * (`capacity-command.ts`); `cli.ts` places them.
 */
import { type InferValue, or } from "../shared/vendor/optique.mjs";
import { capacity, capacityMain } from "./capacity-command.ts";
import { sweeps, sweepsMain } from "./sweeps-command.ts";

export const reports = or(sweeps, capacity);

export type ReportArguments = InferValue<typeof reports>;

/** Run the report `args` names; the exit code. */
export function reportMain(args: ReportArguments): number {
  if (args.action === "capacity")
    return capacityMain({
      json: args.json,
      reviewDatabases: args.reviewDatabases,
      ...(args.days === undefined ? {} : { days: args.days }),
    });
  return sweepsMain({
    json: args.json,
    ...(args.days === undefined ? {} : { days: args.days }),
    ...(args.threshold === undefined ? {} : { threshold: args.threshold }),
  });
}
