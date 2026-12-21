// Scope: who carries out a `bind-source` command: the running Hub, which keeps
// the bindings of an owner without a registry in its own store, or the commands
// that read and write a named registry themselves.
import {
  configuredSubjects,
  inNamedRegistry,
  type SourcesConfig,
} from "./sources-config.ts";

/** Whether a registry that the configuration names holds the teams' bindings. */
const teamsInRegistry = (sources: SourcesConfig): boolean =>
  sources.linear !== undefined &&
  inNamedRegistry(sources, {
    kind: "tracker",
    trackerInstanceId: sources.linear.organizationId,
    trackerNamespace: "",
  });

/** The running Hub answers for a repository, and for what no named registry
 * holds. Every option but `--json` belongs to the registry's commands, so with
 * one of them nothing is ever written to the Hub's store. */
export function asksRunningHub(
  {
    action,
    positionals: [target = ""],
  }: { readonly action: string; readonly positionals: readonly string[] },
  args: readonly string[],
  sources: SourcesConfig,
): boolean {
  if (action === "confirm") return true;
  if (action === "check") return false;
  if (args.some((arg) => arg.startsWith("--") && arg !== "--json"))
    return false;
  if (action === "list")
    return !configuredSubjects(sources).every((subject) =>
      inNamedRegistry(sources, subject),
    );
  return target.includes("/") || !teamsInRegistry(sources);
}
