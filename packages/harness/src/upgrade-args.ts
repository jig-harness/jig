// Scope: what `jig upgrade` is asked to do, read from its parsed options.
import type { InstallRequest } from "./install-args.ts";
import type { InstallationRecord, RequestedTool } from "./record.ts";

/** The options `jig upgrade` takes, as the command line parser reads them. */
export interface UpgradeArguments {
  /** A directory holding the successor's `manifest.json` and `jig-<platform>`. */
  readonly release: string;
  /** Plugin roots and programs that replace a recorded tool's, or add one. */
  readonly tools: readonly RequestedTool[];
  readonly bun: string | undefined;
  readonly json: boolean;
  /** Leaves each agent tool's own copy of the plugin as it is. */
  readonly keepToolPlugins: boolean;
}

/**
 * The install request an upgrade makes: git, gh, forges, dependency directory
 * names, tools and the trusted key all come from the record, so an upgrade never reads a key file
 * and never trusts a new key. A `--tool` replaces that tool's plugin root and
 * program, or adds one.
 */
export function upgradeRequest(
  record: InstallationRecord,
  args: Pick<UpgradeArguments, "release" | "tools">,
): InstallRequest {
  const recorded: RequestedTool[] = record.tools.map(
    ({ id, pluginRoot, program }) => ({ id, pluginRoot, program }),
  );
  const tools = [
    ...recorded.filter(
      (tool) => !args.tools.some((next) => next.id === tool.id),
    ),
    ...args.tools,
  ];
  return {
    release: args.release,
    key: { text: record.trustedKey },
    expectedRecord: record,
    tools,
    programs: record.programs,
    forges: record.forges,
    ...(record.dependencyDirs === undefined
      ? {}
      : { dependencyDirs: record.dependencyDirs }),
  };
}
