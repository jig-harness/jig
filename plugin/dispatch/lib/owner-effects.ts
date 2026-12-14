/** Dispatch starts these effects only through the repository's owner permission. */
export type OwnerDuty =
  | "notice"
  | "labels"
  | "board"
  | "steward"
  | "reflection"
  | "epic-accept";

export type OwnerPermit = (duty: OwnerDuty) => Promise<boolean>;

export const OWNER_WAIT = "waiting for the repository's owner permission";
export const OWNER_EFFECT_MS = 30_000;

/** At the point of an effect, no await may separate the permit from starting it. */
export async function runOwnerEffect<T>(
  permit: OwnerPermit | undefined,
  duty: OwnerDuty,
  run: () => Promise<T>,
): Promise<T | undefined> {
  if (permit !== undefined && !(await permit(duty))) return undefined;
  return run();
}

/** The shared launch boundary also covers replay of an owner-only pass. */
export function runOwnerLaunch<T>(
  permit: OwnerPermit | undefined,
  stage: string,
  start: () => Promise<T>,
): Promise<T | undefined> {
  return stage === "steward" || stage === "epic-accept"
    ? runOwnerEffect(permit, stage, start)
    : start();
}

export function ownerLaunchDeadline(
  permit: OwnerPermit | undefined,
  stage: string,
): number | undefined {
  return permit !== undefined &&
    (stage === "steward" || stage === "epic-accept")
    ? OWNER_EFFECT_MS
    : undefined;
}
