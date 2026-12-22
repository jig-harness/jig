/**
 * Configuration-only names for a dispatcher stage. A configuration file may
 * call the pull-request driving stage `drive`; every parser that reads a
 * stage name from configuration (`repositories[].stages` and
 * `accounts[].stages` in the machine file, `routing.stages` in the
 * repository's configuration) reads it as `rearm`, the stage's one name
 * everywhere past the parser: launch records, claims, snapshots, state,
 * telemetry and earlier command records.
 */
export const STAGE_ALIASES: Readonly<Record<string, string>> = {
  drive: "rearm",
};

/** The stage `name` stands for: an alias's stage, else `name` itself. */
export function canonicalStage(name: string): string {
  return Object.hasOwn(STAGE_ALIASES, name)
    ? (STAGE_ALIASES[name] ?? name)
    : name;
}

/**
 * A parenthetical naming each configuration-only alias and the stage it
 * stands for, for a refusal that lists the stages a field accepts. Empty
 * when the module declares no alias, so the caller's sentence still reads.
 */
export function aliasHint(): string {
  const pairs = Object.entries(STAGE_ALIASES).map(
    ([alias, stage]) => `${alias} names ${stage}`,
  );
  return pairs.length === 0 ? "" : ` (${pairs.join("; ")})`;
}

/**
 * Why a list or mapping that names `earlier` and then `later`, both standing
 * for one stage, is refused: the same name twice, or an alias beside its
 * stage. `where` names the field.
 */
export function repeatedStage(
  where: string,
  earlier: string,
  later: string,
): string {
  if (earlier === later) return `${where} lists ${later} twice`;
  const stage = canonicalStage(later);
  const alias = earlier === stage ? later : earlier;
  return `${where} names both ${earlier} and ${later}, one stage: ${alias} is a configuration name for ${stage}; keep one`;
}
