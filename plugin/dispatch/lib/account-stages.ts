/**
 * The stages in the machine file: the ones a repository's entry enables
 * (`repositories[].stages`), and the launching stages an account serves
 * (`accounts[].stages`).
 *
 * An account with no `stages` serves every stage that launches a session.
 * One that lists them is passed over, before weights, turns, walls and slots
 * are weighed, for an action of any other stage: a re-arm, a takeover and a
 * re-drive (a conflict re-drive among them) are the `rearm` stage's.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

/** The stages a machine file can enable. */
const MACHINE_STAGES = [
  "rearm",
  "pickup",
  "followup",
  "notify",
  "steer",
  "steward",
] as const;
export type MachineStage = (typeof MACHINE_STAGES)[number];

/** The stages that launch a session on an account. */
const SERVED_STAGES = ["pickup", "rearm", "followup", "steward"] as const;
export type ServedStage = (typeof SERVED_STAGES)[number];

/** The machine file's stages that start no session, so no account serves them. */
const SESSIONLESS: readonly string[] = MACHINE_STAGES.filter(
  (s) => !(SERVED_STAGES as readonly string[]).includes(s),
);

type Checked<T> = Outcome<T, "invalid">;

function invalid(reason: string): Checked<never> {
  return failed("invalid", reason);
}

/** A repository's stages: a list, possibly empty, of distinct machine stages. */
export function machineStages(
  value: unknown,
  where: string,
): Checked<MachineStage[]> {
  if (value === undefined || value === null) return ok([]);
  if (!Array.isArray(value)) return invalid(`${where} must be a list`);
  if (
    value.some((s) => !(MACHINE_STAGES as readonly unknown[]).includes(s)) ||
    new Set(value).size !== value.length
  )
    return invalid(
      `${where} must list distinct stages from ${MACHINE_STAGES.join(", ")}`,
    );
  return ok(value as MachineStage[]);
}

/**
 * An account's list of the `noun`s it serves: `undefined` when left out
 * (every one), else a nonempty list of distinct names from `names`. `refused`
 * gives the reason for a name that gets its own; `where` names the account.
 */
export function servedList<T extends string>(
  value: unknown,
  where: string,
  noun: string,
  names: readonly T[],
  refused: (name: string) => string | null = () => null,
): Checked<T[] | undefined> {
  if (value === undefined) return ok(undefined);
  const known = names.join(", ");
  if (!Array.isArray(value))
    return invalid(`${where} must be a list of ${noun}s from ${known}`);
  if (value.length === 0)
    return invalid(
      `${where} is empty: list the ${noun}s the account serves from ${known}, or leave it out to serve every one`,
    );
  const seen = new Set<unknown>();
  for (const name of value) {
    if (typeof name !== "string")
      return invalid(`${where} must list ${noun} names from ${known}`);
    const own = refused(name);
    if (own !== null) return invalid(own);
    if (!(names as readonly unknown[]).includes(name))
      return invalid(
        `${where} names an unknown ${noun} ${name}: an account serves ${known}`,
      );
    if (seen.has(name)) return invalid(`${where} lists ${name} twice`);
    seen.add(name);
  }
  return ok([...(value as T[])]);
}

/** An account's stages: launching stages only (`servedList`). */
export function accountStages(
  value: unknown,
  where: string,
): Checked<ServedStage[] | undefined> {
  return servedList(value, where, "stage", SERVED_STAGES, (stage) =>
    SESSIONLESS.includes(stage)
      ? `${where} names ${stage}, a stage that launches no session: an account serves ${SERVED_STAGES.join(", ")}`
      : null,
  );
}

/** Whether an account serves `stage`: every account serves every stage its file does not narrow. */
export function serves(
  account: { stages?: readonly ServedStage[] | undefined },
  stage: string,
): boolean {
  return (
    account.stages === undefined ||
    (account.stages as readonly string[]).includes(stage)
  );
}

/**
 * The accounts that serve each launching stage, by name.
 */
export function stageAccounts(
  accounts: ReadonlyArray<{
    name: string;
    stages?: readonly ServedStage[] | undefined;
  }>,
): Record<ServedStage, string[]> {
  const out = {} as Record<ServedStage, string[]>;
  for (const stage of SERVED_STAGES)
    out[stage] = accounts.filter((a) => serves(a, stage)).map((a) => a.name);
  return out;
}
