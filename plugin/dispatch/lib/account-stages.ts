/**
 * The stages in the machine file: the ones a repository's entry enables
 * (`repositories[].stages`), and the launching stages an account serves
 * (`accounts[].stages`).
 *
 * An account with no `stages` serves every stage that launches a session.
 * One that lists them is passed over, before weights, turns, walls and slots
 * are weighed, for an action of any other stage: a re-arm, a takeover and a
 * re-drive (a conflict re-drive among them) are the `rearm` stage's.
 *
 * Either list may name `rearm` as `drive`, its configuration-only name
 * (`shared/stage-aliases.ts`); both read it as `rearm`.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  aliasHint,
  canonicalStage,
  repeatedStage,
} from "../../shared/stage-aliases.ts";

/** The stages a machine file can enable. */
const MACHINE_STAGES = [
  "rearm",
  "pickup",
  "followup",
  "notify",
  "steer",
  "steward",
  "epic-accept",
] as const;
export type MachineStage = (typeof MACHINE_STAGES)[number];

/** The stages that launch a session on an account, and so the ones an account can narrow. */
export const SERVED_STAGES = [
  "pickup",
  "rearm",
  "followup",
  "steward",
  "epic-accept",
] as const;
export type ServedStage = (typeof SERVED_STAGES)[number];

/** The machine file's stages that start no session, so no account serves them. */
const SESSIONLESS: readonly string[] = MACHINE_STAGES.filter(
  (s) => !(SERVED_STAGES as readonly string[]).includes(s),
);

type Checked<T> = Outcome<T, "invalid">;

function invalid(reason: string): Checked<never> {
  return failed("invalid", reason);
}

/** A repository's stages: a list, possibly empty, of distinct machine stages, `drive` read as `rearm`. */
export function machineStages(
  value: unknown,
  where: string,
): Checked<MachineStage[]> {
  if (value === undefined || value === null) return ok([]);
  if (!Array.isArray(value)) return invalid(`${where} must be a list`);
  const written = new Map<string, string>();
  for (const name of value) {
    const stage = typeof name === "string" ? canonicalStage(name) : name;
    if (!(MACHINE_STAGES as readonly unknown[]).includes(stage))
      return invalid(
        `${where} must list distinct stages from ${MACHINE_STAGES.join(", ")}${aliasHint()}`,
      );
    const earlier = written.get(stage as string);
    if (earlier !== undefined)
      return invalid(repeatedStage(where, earlier, name as string));
    written.set(stage as string, name as string);
  }
  return ok([...written.keys()] as MachineStage[]);
}

/**
 * An account's list of the `noun`s it serves: `undefined` when left out
 * (every one), else a nonempty list of distinct names from `names`. `refused`
 * gives the reason for a name that gets its own; `canonical` reads a name
 * written another way as the one it stands for, which two entries may not
 * share; `where` names the account.
 */
export function servedList<T extends string>(
  value: unknown,
  where: string,
  noun: string,
  names: readonly T[],
  refused: (name: string) => string | null = () => null,
  canonical: (name: string) => string = (name) => name,
): Checked<T[] | undefined> {
  if (value === undefined) return ok(undefined);
  const known = names.join(", ");
  if (!Array.isArray(value))
    return invalid(`${where} must be a list of ${noun}s from ${known}`);
  if (value.length === 0)
    return invalid(
      `${where} is empty: list the ${noun}s the account serves from ${known}, or leave it out to serve every one`,
    );
  const written = new Map<string, string>();
  for (const name of value) {
    if (typeof name !== "string")
      return invalid(`${where} must list ${noun} names from ${known}`);
    const own = refused(name);
    if (own !== null) return invalid(own);
    const read = canonical(name);
    if (!(names as readonly unknown[]).includes(read))
      return invalid(
        `${where} names an unknown ${noun} ${name}: an account serves ${known}`,
      );
    const earlier = written.get(read);
    if (earlier !== undefined)
      return invalid(
        earlier === name
          ? `${where} lists ${name} twice`
          : repeatedStage(where, earlier, name),
      );
    written.set(read, name);
  }
  return ok([...written.keys()] as T[]);
}

/** An account's stages: launching stages only (`servedList`), `drive` read as `rearm`. */
export function accountStages(
  value: unknown,
  where: string,
): Checked<ServedStage[] | undefined> {
  return servedList(
    value,
    where,
    "stage",
    SERVED_STAGES,
    (stage) =>
      SESSIONLESS.includes(stage)
        ? `${where} names ${stage}, a stage that launches no session: an account serves ${SERVED_STAGES.join(", ")}`
        : null,
    canonicalStage,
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
