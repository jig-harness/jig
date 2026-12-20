// Scope: the host's one slot, as it is on disk. Each step is written before it
// is taken, so whatever kills this process, the next one knows what may have
// happened. It never continues an attempt: it ends what is left of it and
// gives the work back.
import type { WorkOfferedEvent } from "@jig/protocol/contract";
import { readPrivate, removePrivate, writePrivate } from "../private-file.ts";
import type { Claim, Grant, ReleaseReason } from "./hub.ts";
import type { ProcessName } from "./process.ts";

export type Offer = WorkOfferedEvent["payload"];

export type Held =
  /** The hub was asked, or is about to be. */
  | { readonly phase: "claiming"; readonly offer: Offer; readonly claim: Claim }
  /** The hub granted the attempt, and nothing was started for it. */
  | { readonly phase: "granted"; readonly offer: Offer; readonly grant: Grant }
  /** The harness may run. Until `process` is written it has no order. */
  | {
      readonly phase: "launched";
      readonly offer: Offer;
      readonly grant: Grant;
      readonly process?: ProcessName;
    }
  /** Nothing of the attempt runs any more, and the hub is to be told. */
  | {
      readonly phase: "ending";
      readonly offer: Offer;
      readonly grant: Grant;
      readonly reason: ReleaseReason;
    };

const PHASES = ["claiming", "granted", "launched", "ending"];

export class SlotError extends Error {}

/** This program is the file's only writer, so only its outline is checked. */
function isHeld(value: unknown): value is Held {
  if (typeof value !== "object" || value === null) return false;
  const { phase, offer, claim, grant } = value as Record<string, unknown>;
  return (
    PHASES.includes(String(phase)) &&
    typeof offer === "object" &&
    typeof (phase === "claiming" ? claim : grant) === "object"
  );
}

export function openSlot(path: string) {
  return {
    read(): Held | undefined {
      const text = readPrivate(path);
      if (text === undefined) return undefined;
      const value: unknown = JSON.parse(text);
      if (!isHeld(value))
        throw new SlotError("The attempt file is not one this program wrote");
      return value;
    },
    write(held: Held) {
      writePrivate(path, JSON.stringify(held));
    },
    clear: () => removePrivate(path),
  };
}

export type Slot = ReturnType<typeof openSlot>;
