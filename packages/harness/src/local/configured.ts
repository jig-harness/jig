// Scope: what the configuration the skills will read makes them write to
// beside the checkout's remotes: the repository whose issues they work on, the
// board that holds those issues' states, and the one that keeps reflections.
// The same layers are read as the skills read. Configuration only adds targets
// to prove; it never says where a registry is. A tracker that has no proof yet
// refuses the run.
import { layeredConfig } from "../../../../plugin/shared/consumer.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { type Fields, fields } from "../shape.ts";
import { GITHUB } from "./github.ts";
import type { Remote } from "./remotes.ts";

const SLUG = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const BOARD =
  /^https:\/\/github\.com\/(?:orgs|users)\/([A-Za-z0-9._-]+)\/projects\/\d+\/?(?:[?#].*)?$/;

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

const section = (value: unknown): Fields => {
  const read = fields(value, "configuration");
  return read.ok ? read.value : {};
};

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

/** The repositories the configuration at `root` adds to `remotes`, or the refusal for a target nothing can prove. */
export function configuredTargets(
  root: string,
  remotes: readonly Remote[],
  env: Readonly<Record<string, string | undefined>>,
): Outcome<readonly Remote[]> {
  let config: Fields;
  try {
    config = layeredConfig(root, env).values;
  } catch {
    // Its message may quote the file, which is the checkout's.
    return unverified(
      "the Jig configuration cannot be read, so what the skill writes to is unknown",
    );
  }
  const tracker = section(config.issue_tracker);
  const adapter = isSet(tracker.adapter) ? tracker.adapter : "github";
  if (adapter !== "github")
    return unverified(
      "the configured issue tracker is not GitHub Issues, and nothing can prove another tracker's namespace unmanaged yet",
    );
  const github = section(tracker.github);
  const issues = repositoryOf(
    github.repository,
    "issue_tracker.github.repository",
  );
  if (!issues.ok) return issues;
  const reflection = section(config.reflection);
  const reflections = repositoryOf(
    reflection.store === "github"
      ? section(reflection.github).repository
      : undefined,
    "reflection.github.repository",
  );
  if (!reflections.ok) return reflections;
  const owners = [...remotes, ...issues.value].map(({ owner }) =>
    owner.toLowerCase(),
  );
  return (
    boardProblem(github.project, owners) ??
    ok([...issues.value, ...reflections.value])
  );
}
