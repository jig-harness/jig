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

const hasRegistryOption = (args: readonly string[]): boolean =>
  args.some((arg) => arg.startsWith("--") && arg !== "--json");

/** What each command goes by when none of the registry's options is given. A
 * repository is bound in the running Hub alone, which refuses one that a named
 * registry holds. */
const ASKS_HUB: Readonly<
  Record<string, (sources: SourcesConfig, target: string) => boolean>
> = {
  list: (sources) =>
    !configuredSubjects(sources).every((subject) =>
      inNamedRegistry(sources, subject),
    ),
  check: () => false,
};

const asksForSource = (sources: SourcesConfig, target: string): boolean =>
  target.includes("/") || !teamsInRegistry(sources);

/** Whether the running Hub carries out a command other than `confirm`, which is
 * always its own. Every option but `--json` belongs to the
 * registry's commands, so with one of them nothing is ever written to the Hub's
 * store. */
export function asksRunningHub(
  {
    action,
    positionals,
  }: { readonly action: string; readonly positionals: readonly string[] },
  args: readonly string[],
  sources: SourcesConfig,
): boolean {
  if (hasRegistryOption(args)) return false;
  return (ASKS_HUB[action] ?? asksForSource)(sources, positionals[0] ?? "");
}
