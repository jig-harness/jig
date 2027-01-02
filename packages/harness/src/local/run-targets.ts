// Scope: every repository one local run can be seen to write to before it
// starts: those of the checkout, of the repository a variable names in its
// place and of the clones the person mapped the named repositories to; what
// the configuration of each adds; and what the arguments name. Anything found
// on the way that could lead the tool elsewhere afterwards refuses.
import { consumerRoot } from "../../../../plugin/shared/consumer.ts";
import { ok, type Outcome } from "../refusal.ts";
import type { TOOLS } from "../tools.ts";
import type { WorkflowName } from "./workflows.ts";
import {
  configuredTargets,
  mappedClone,
  readConfiguration,
  type Writes,
} from "./configured.ts";
import { type Named, namedBy } from "./arguments.ts";
import {
  distinct,
  forgeRemotes,
  type Git,
  hostsOf,
  type Remote,
  workingTrees,
} from "./remotes.ts";
import { settingsProblem } from "./tool-settings.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** A checkout and the environment work in it runs with. */
interface Checkout {
  readonly git: string;
  readonly cwd: string;
  readonly env: Env;
}

interface Asked extends Checkout {
  readonly settings: (typeof TOOLS)[keyof typeof TOOLS]["settings"];
  readonly workflow: WorkflowName;
  readonly args: readonly string[];
}

/** What the checkout at `root` reads from and publishes to, with what its configuration names. */
function targetsAt(
  git: Git,
  root: string,
  env: Env,
  writes: Writes,
): Outcome<readonly Remote[]> {
  const remotes = forgeRemotes(git, root);
  if (!remotes.ok) return remotes;
  const config = readConfiguration(root, env);
  if (!config.ok) return config;
  const configured = configuredTargets(config.value, writes);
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

/** What a run writes to, and the arguments the tool is given. */
export interface RunTargets {
  readonly targets: readonly Remote[];
  readonly args: readonly string[];
}

/** Every target of the run, each once, or the refusal for one nothing can prove. */
export const runTargets = ({
  settings,
  workflow,
  args,
  ...checkout
}: Asked): Outcome<RunTargets> =>
  checkoutTargets(
    checkout,
    (own) => namedBy(workflow, args, own, hostsOf(own)),
    settings,
  );

/** Every repository work in the checkout writes to, with those `naming` adds to its own; `settings` are the files that could lead an agent tool elsewhere, and `writes` says whether a tracker may be written to as well. */
export function checkoutTargets(
  { git: program, cwd, env }: Checkout,
  naming: (own: readonly Remote[]) => Outcome<Named>,
  settings?: Asked["settings"],
  writes: Writes = "any",
): Outcome<RunTargets> {
  const git: Git = { program, env };
  const own = forgeRemotes(git, cwd);
  if (!own.ok) return own;
  // The skills work on the repository this names, which a variable can move.
  const root = consumerRoot(cwd, env);
  const named = naming(own.value);
  if (!named.ok) return named;
  const clones = clonesOf(named.value.targets, root, env);
  if (!clones.ok) return clones;
  const trees: string[] = [];
  for (const at of [cwd, root, ...clones.value]) {
    const found = workingTrees(git, at);
    if (!found.ok) return found;
    trees.push(at, ...found.value);
  }
  const problem = settingsProblem(settings?.([...new Set(trees)], env) ?? []);
  if (problem !== undefined) return problem;
  const targets = [...own.value, ...named.value.targets];
  // What names a place for the checkout does not follow the work into a clone.
  const { JIG_CONSUMER_ROOT: _, JIG_OVERLAY: __, ...elsewhere } = env;
  // The skills read the configuration of the checkout itself as well as of the root a variable names.
  const roots = cwd === root ? [root] : [cwd, root];
  for (const [at, its] of [
    ...roots.map((place) => [place, env] as const),
    ...clones.value.map((clone) => [clone, elsewhere] as const),
  ]) {
    const found = targetsAt(git, at, its, writes);
    if (!found.ok) return found;
    targets.push(...found.value);
  }
  return ok({ targets: distinct(targets), args: named.value.args });
}
