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

type OwnerLaunch =
  | string
  | {
      action: string;
      stewardResume?: string;
      stewardDecision?: number;
    };

function launchDuty(
  launch: OwnerLaunch,
): "steward" | "epic-accept" | undefined {
  if (typeof launch === "string")
    return launch === "steward" || launch === "epic-accept"
      ? launch
      : undefined;
  if (
    launch.stewardResume !== undefined ||
    launch.stewardDecision !== undefined
  )
    return "steward";
  return launchDuty(launch.action);
}

export function ownerEffectSignal(signal?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(OWNER_EFFECT_MS);
  return signal === undefined ? limit : AbortSignal.any([signal, limit]);
}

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
  launch: OwnerLaunch,
  start: () => Promise<T>,
): Promise<T | undefined> {
  const duty = launchDuty(launch);
  return duty === undefined ? start() : runOwnerEffect(permit, duty, start);
}

export function ownerLaunchDeadline(
  permit: OwnerPermit | undefined,
  launch: OwnerLaunch,
): number | undefined {
  return permit !== undefined && launchDuty(launch) !== undefined
    ? OWNER_EFFECT_MS
    : undefined;
}
