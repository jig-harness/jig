// Scope: every repository one local run can be seen to write to before it
// starts: those of the checkout, of the repository a variable names in its
// place and of the clones the person mapped the named repositories to; what
// the configuration of each adds; and what the arguments name. Anything found
// on the way that could lead the tool elsewhere afterwards refuses.
import { consumerRoot } from "../../../../plugin/shared/consumer.ts";
import { ok, type Outcome } from "../refusal.ts";
import type { TOOLS } from "../tools.ts";
import {
  configuredTargets,
  mappedClone,
  readConfiguration,
} from "./configured.ts";
import { GITHUB } from "./github.ts";
import {
  distinct,
  forgeRemotes,
  hostsOf,
  type Remote,
  workingTrees,
} from "./remotes.ts";
import { argumentTargets, bareNumbers } from "./targets.ts";
import { settingsProblem } from "./tool-settings.ts";

type Env = Readonly<Record<string, string | undefined>>;

interface Asked {
  readonly git: string;
  readonly settings: (typeof TOOLS)[keyof typeof TOOLS]["settings"];
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Env;
}

/** What the checkout at `root` reads from and publishes to, with what its configuration names. */
function targetsAt(
  git: string,
  root: string,
  env: Env,
): Outcome<readonly Remote[]> {
  const remotes = forgeRemotes(git, root);
  if (!remotes.ok) return remotes;
  const config = readConfiguration(root, env);
  if (!config.ok) return config;
  const configured = configuredTargets(config.value);
  return configured.ok
    ? ok([...remotes.value, ...configured.value])
    : configured;
}

/** The clones `drive-pr` would work in instead of the checkout at `root`. */
function clonesOf(
  named: readonly Remote[],
  root: string,
  env: Env,
): Outcome<readonly string[]> {
  const config = readConfiguration(root, env);
  if (!config.ok) return config;
  const clones: string[] = [];
  for (const repository of named) {
    const clone = mappedClone(config.value, repository, env);
    if (!clone.ok) return clone;
    if (clone.value !== undefined) clones.push(clone.value);
  }
  return ok(clones);
}

/** Every target of the run, each once, or the refusal for one nothing can prove. */
export function runTargets({
  git,
  settings,
  args,
  cwd,
  env,
}: Asked): Outcome<readonly Remote[]> {
  const own = forgeRemotes(git, cwd);
  if (!own.ok) return own;
  // The skills work on the repository this names, which a variable can move.
  const root = consumerRoot(cwd, env);
  const named = argumentTargets(args, hostsOf(own.value), [GITHUB]);
  if (!named.ok) return named;
  const numbers = bareNumbers(args);
  if (!numbers.ok) return numbers;
  const clones = clonesOf(named.value, root, env);
  if (!clones.ok) return clones;
  const trees: string[] = [];
  for (const at of [cwd, root, ...clones.value]) {
    const found = workingTrees(git, at);
    if (!found.ok) return found;
    trees.push(at, ...found.value);
  }
  const problem = settingsProblem(settings?.([...new Set(trees)], env) ?? []);
  if (problem !== undefined) return problem;
  // A number on its own may be a pull request of the checkout's repository, whose head may be elsewhere.
  const targets = [
    ...own.value,
    ...named.value,
    ...own.value.flatMap((remote) =>
      numbers.value.map((maybePull) => ({ ...remote, maybePull })),
    ),
  ];
  // What names a place for the checkout does not follow the work into a clone.
  const { JIG_CONSUMER_ROOT: _, JIG_OVERLAY: __, ...elsewhere } = env;
  // The skills read the configuration of the checkout itself as well as of the root a variable names.
  const roots = cwd === root ? [root] : [cwd, root];
  for (const [at, its] of [
    ...roots.map((place) => [place, env] as const),
    ...clones.value.map((clone) => [clone, elsewhere] as const),
  ]) {
    const found = targetsAt(git, at, its);
    if (!found.ok) return found;
    targets.push(...found.value);
  }
  return ok(distinct(targets));
}
