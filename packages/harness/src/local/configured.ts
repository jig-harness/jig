// Scope: what the configuration the skills will read makes them write to
// beside the checkout's remotes: the repository whose issues they work on, the
// board that holds those issues' states, and the one that keeps reflections.
// The same layers are read as the skills read. Configuration only adds targets
// to prove; it never says where a registry is. A tracker that has no proof yet
// refuses the run.
import { clonePath } from "../../../../plugin/shared/config-layers.ts";
import { layeredConfig } from "../../../../plugin/shared/consumer.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { type Fields, fields } from "../shape.ts";
import { GITHUB } from "./github.ts";
import type { Remote } from "./remotes.ts";

const SLUG = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const BOARD =
  /^https:\/\/github\.com\/(?:orgs|users)\/([A-Za-z0-9._-]+)\/projects\/\d+\/?(?:[?#].*)?$/;

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/** A section of the configuration; one that is no section has a meaning nothing here can tell. */
function section(value: unknown, field: string): Outcome<Fields> {
  if (value === undefined || value === null) return ok({});
  const read = fields(value, field);
  return read.ok
    ? ok(read.value)
    : unverified(`${field} is not a mapping, so what it means is unproven`);
}

const isSet = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "";

/** The repository `value` names, for the setting called `field`. */
function repositoryOf(value: unknown, field: string): Outcome<Remote[]> {
  if (!isSet(value)) return ok([]);
  const [, owner, name] = SLUG.exec(String(value)) ?? [];
  return owner === undefined || name === undefined
    ? unverified(`${field} names no repository, so what it means is unproven`)
    : ok([{ host: GITHUB, owner, name }]);
}

/** Why the board at `value` is not its targets' owner's own, or nothing when it is. */
function boardProblem(
  value: unknown,
  owners: readonly string[],
): Refusal | undefined {
  if (!isSet(value)) return undefined;
  const owner = BOARD.exec(String(value))?.[1]?.toLowerCase();
  return owner !== undefined && owners.includes(owner)
    ? undefined
    : unverified(
        "issue_tracker.github.project is a board of an owner none of whose repositories this run proves",
      );
}

/** The configuration the skills read at `root`, in its layers. */
export function readConfiguration(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Outcome<Fields> {
  try {
    return ok(layeredConfig(root, env).values);
  } catch (error) {
    // Its message may quote the file, which is the checkout's.
    return unverified(
      `the Jig configuration of ${root} cannot be read (${errorName(error)}), so what the skill writes to is unknown`,
    );
  }
}

/** The clone on this machine in which `drive-pr` works on `repository`, when the person mapped one. */
export function mappedClone(
  config: Fields,
  { owner, name }: Remote,
  env: Readonly<Record<string, string | undefined>>,
): Outcome<string | undefined> {
  try {
    return ok(clonePath(config, `${owner}/${name}`, env));
  } catch (error) {
    return unverified(
      `the clones setting cannot be read (${errorName(error)})`,
    );
  }
}

/** The repository the issues are in and the board's problem, from `issue_tracker`. */
function trackerTargets(
  value: unknown,
  remotes: readonly Remote[],
): Outcome<Remote[]> {
  const tracker = section(value, "issue_tracker");
  if (!tracker.ok) return tracker;
  const { adapter } = tracker.value;
  if (isSet(adapter) && adapter !== "github")
    return unverified(
      "the configured issue tracker is not GitHub Issues, and nothing can prove another tracker's namespace unmanaged yet",
    );
  const github = section(tracker.value.github, "issue_tracker.github");
  if (!github.ok) return github;
  const issues = repositoryOf(
    github.value.repository,
    "issue_tracker.github.repository",
  );
  if (!issues.ok) return issues;
  const owners = [...remotes, ...issues.value].map(({ owner }) =>
    owner.toLowerCase(),
  );
  return boardProblem(github.value.project, owners) ?? issues;
}

/** The repository reflections are kept in, from `reflection`. */
function reflectionTargets(value: unknown): Outcome<Remote[]> {
  const reflection = section(value, "reflection");
  if (!reflection.ok) return reflection;
  if (reflection.value.store !== "github") return ok([]);
  const github = section(reflection.value.github, "reflection.github");
  return github.ok
    ? repositoryOf(github.value.repository, "reflection.github.repository")
    : github;
}

/** The repositories `config` adds to `remotes`, or the refusal for a target nothing can prove. */
export function configuredTargets(
  config: Fields,
  remotes: readonly Remote[],
): Outcome<readonly Remote[]> {
  const issues = trackerTargets(config.issue_tracker, remotes);
  if (!issues.ok) return issues;
  const reflections = reflectionTargets(config.reflection);
  return reflections.ok
    ? ok([...issues.value, ...reflections.value])
    : reflections;
}
