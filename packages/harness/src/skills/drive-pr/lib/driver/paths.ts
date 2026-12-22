/** The scripts the driver starts, by their place in the skill, whatever the consumer working directory. */
import { driveScript } from "../scripts.ts";

export const driveState = driveScript("drive-state");

export const driveStatus = driveScript("drive-status");

export const ciHold = driveScript("ci-hold");

export const baseSync = driveScript("base-sync");

export const guardedPush = driveScript("guarded-push");

export const markReady = driveScript("mark-ready");

export const captureIntentChain = driveScript("capture-intent-chain");

export const drives = driveScript("drives");

export const driveTs = driveScript("drive");
