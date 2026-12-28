// Scope: the words a person reads for the declared priority lanes and what a
// paused lane means to the queue.
import type { ViewerRowUpdate } from "@jig/protocol/contract";

type Lane = NonNullable<ViewerRowUpdate["pausedLane"]>;

/** Each weighted priority lane, as a person reads it. */
export const laneName: Record<Lane, string> = {
  core: "Core",
  tactical: "Tactical",
  peripheral: "Peripheral",
  "bug-other": "Other bugs",
};

/** Why a pickup is held while its weighted priority lane is paused. */
export const lanePaused = (lane: Lane) =>
  `${laneName[lane]} priority lane paused`;
