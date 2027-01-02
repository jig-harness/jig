// Scope: what the configuration the skills will read makes them write to
// beside the checkout's remotes: the repository whose issues they work on, the
// board that holds those issues' states, and the one that keeps reflections.
// The same layers are read as the skills read. Configuration only adds targets
// to prove; it never says where a registry is. A tracker that has no proof yet
// refuses the run, and every write but one to the repository itself.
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
  const [, owner, name] =
    (typeof value === "string" ? SLUG.exec(value) : null) ?? [];
  return owner === undefined || name === undefined
    ? unverified(`${field} names no repository, so what it means is unproven`)
    : ok([{ host: GITHUB, owner, name }]);
}

/** A project board spans repositories whose bindings differ, and the registry binds one repository or tracker namespace; nothing proves a board unmanaged. */
const boardProblem = (value: unknown): Refusal | undefined =>
  isSet(value)
    ? unverified(
        "issue_tracker.github.project names a board, and nothing can prove a board unmanaged yet; take it out of the configuration for a local run",
      )
    : undefined;

/** The configuration the skills read at `root`, in its layers. */
export function readConfiguration(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Outcome<Fields> {
  return readConfigurationText(root, undefined, env);
}

/** The configuration the skills read at `where`, with `text` in place of the repository layer's file (`null` when absent). */
export function readConfigurationText(
  where: string,
  text: string | null | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Outcome<Fields> {
  try {
    return ok(layeredConfig(where, env, text).values);
  } catch (error) {
    // Its message may quote the file, which is the checkout's or pull request's.
    return unverified(
      `the Jig configuration of ${where} cannot be read (${errorName(error)}), so what the skill writes to is unknown`,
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

/** What is about to be written: `any`, as far as can be told, or only to the `repository` and its pull requests, which leaves a tracker that no proof exists for untouched. */
export type Writes = "any" | "repository";

/** The repository the issues are in and the board's problem, from `issue_tracker`. */
function trackerTargets(value: unknown, writes: Writes): Outcome<Remote[]> {
  const tracker = section(value, "issue_tracker");
  if (!tracker.ok) return tracker;
  const { adapter } = tracker.value;
  if (isSet(adapter) && adapter !== "github")
    return writes === "repository"
      ? ok([])
      : unverified(
          "the configured issue tracker is not GitHub Issues, and nothing can prove another tracker's namespace unmanaged yet",
        );
  const github = section(tracker.value.github, "issue_tracker.github");
  if (!github.ok) return github;
  const issues = repositoryOf(
    github.value.repository,
    "issue_tracker.github.repository",
  );
  if (!issues.ok) return issues;
  return writes === "repository"
    ? issues
    : (boardProblem(github.value.project) ?? issues);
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

/** The repositories `config` names, or the refusal for a target nothing can prove. */
export function configuredTargets(
  config: Fields,
  writes: Writes = "any",
): Outcome<readonly Remote[]> {
  const issues = trackerTargets(config.issue_tracker, writes);
  if (!issues.ok) return issues;
  const reflections = reflectionTargets(config.reflection);
  return reflections.ok
    ? ok([...issues.value, ...reflections.value])
    : reflections;
}
