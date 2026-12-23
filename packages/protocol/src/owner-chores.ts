// Scope: a repository's opt-in to the hub owner's chores, read from
// `.config/jig.yaml` in one place so the installer's preflight check and the
// host that acquires an owner lease agree.

export interface OwnerChoresOptIn {
  /** Pull-request state labels (`dispatch.labels.enabled`). */
  readonly labels: boolean;
  /** Notices posted on a branch (`dispatch.notices_branch`). */
  readonly notices: boolean;
  /** Board updates (`issue_tracker.states`, or a GitHub Projects board). */
  readonly board: boolean;
}

export const NO_OWNER_CHORES: OwnerChoresOptIn = {
  labels: false,
  notices: false,
  board: false,
};

const isMapping = (
  value: unknown,
): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "";

function section(root: Readonly<Record<string, unknown>>, key: string) {
  const value = root[key];
  return isMapping(value) ? value : undefined;
}

/** The chores a parsed `.config/jig.yaml` root mapping opts into. Unknown or
 * malformed sections count as no opt-in, so a repository never receives owner
 * duties it did not declare. */
export function ownerChoresOf(root: unknown): OwnerChoresOptIn {
  if (!isMapping(root)) return NO_OWNER_CHORES;
  const dispatch = section(root, "dispatch");
  const labels = section(dispatch ?? {}, "labels");
  const tracker = section(root, "issue_tracker");
  const states = section(tracker ?? {}, "states");
  const github = section(tracker ?? {}, "github");
  const boardStates =
    states !== undefined &&
    Object.values(states).some((name) => nonEmptyText(name));
  const boardProject =
    nonEmptyText(github?.project) &&
    (github?.states_from === undefined || github?.states_from === "project");
  return {
    labels: labels?.enabled === true,
    notices: nonEmptyText(dispatch?.notices_branch),
    board: boardStates || boardProject,
  };
}

/** Parse the text of `.config/jig.yaml`. Missing, empty or malformed text opts
 * into no owner chore. */
export function parseOwnerChores(
  yamlText: string | null | undefined,
): OwnerChoresOptIn {
  if (
    yamlText === null ||
    yamlText === undefined ||
    yamlText.trim() === "" ||
    yamlText.length > 256_000
  )
    return NO_OWNER_CHORES;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yamlText);
  } catch (error) {
    if (error instanceof SyntaxError) return NO_OWNER_CHORES;
    throw error;
  }
  return ownerChoresOf(parsed);
}

/** The chores this repository opts into, in a stable order. */
export function ownerChoreNames(
  optIn: OwnerChoresOptIn,
): readonly ("labels" | "notices" | "board")[] {
  const names: ("labels" | "notices" | "board")[] = [];
  if (optIn.labels) names.push("labels");
  if (optIn.notices) names.push("notices");
  if (optIn.board) names.push("board");
  return names;
}

export const hasOwnerChores = (optIn: OwnerChoresOptIn): boolean =>
  optIn.labels || optIn.notices || optIn.board;
