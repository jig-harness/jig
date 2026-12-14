/**
 * The command lines of `jig dispatch`'s read-only reports over this host's
 * history: the sweep count (`sweeps-command.ts`) and the capacity report
 * (`capacity-command.ts`); `cli.ts` places them.
 */
import { capacityMain } from "./capacity-command.ts";
import type { ReportArguments } from "./command.ts";
import { sweepsMain } from "./sweeps-command.ts";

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
