// Scope: who carries out a `bind-source` command: the running Hub, which keeps
// the bindings of an owner without a registry in its own store, or the commands
// that read and write a named registry themselves.
import {
  configuredSubjects,
  inNamedRegistry,
  type SourcesConfig,
} from "./sources-config.ts";

/** Whether a registry that the configuration names holds the teams' bindings. */
export const teamsInRegistry = (sources: SourcesConfig): boolean =>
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

/** The binding of a Jira project is always in the Hub's own store. */
const isJiraProject = ({ jira }: SourcesConfig, target: string): boolean =>
  jira?.projects.some(({ projectId }) => projectId === target) === true;

const asksForSource = (sources: SourcesConfig, target: string): boolean =>
  target.includes("/") ||
  isJiraProject(sources, target) ||
  !teamsInRegistry(sources);

/** The commands about an owner. The running Hub carries out each, and says
 * itself which options it takes. */
const OF_THE_HUB: ReadonlySet<string> = new Set([
  "confirm",
  "to-registry",
  "from-registry",
]);
export const isOfTheHub = (action: string): boolean => OF_THE_HUB.has(action);

/** Whether the running Hub carries out a command about sources. Every option but `--json` belongs to the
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
