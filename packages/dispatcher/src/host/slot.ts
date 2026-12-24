// Scope: each attempt of the host, as it is on disk. Each step is written before
// it is taken, so whatever kills this process, the next one knows what may have
// happened. It resolves what an attempt left before it takes more work.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { WorkOfferedEvent } from "@jig/protocol/contract";
import { randomId } from "@jig/protocol/hub-client";
import { readPrivate, removePrivate, writePrivate } from "../private-file.ts";
import type { AccountRefusal } from "./account-waits.ts";
import type { CleanupIdentity } from "./workspace-cleanup.ts";
import type { Claim, Grant, ReleaseReason } from "./hub.ts";
import type { ClaimRecord } from "./linear-claim.ts";
import type { ProcessName } from "./process.ts";
import type { Measured } from "./usage.ts";

export type Offer = WorkOfferedEvent["payload"];

export interface CleanupNote {
  readonly identity?: CleanupIdentity | undefined;
  readonly exitObserved: boolean;
}

export interface WorkspacePreparation {
  readonly identity?: CleanupIdentity | undefined;
  readonly setupEnded: boolean;
}

/** What a worker said when it refused its order. */
export interface Refused {
  readonly code: string;
  readonly reason: string;
  readonly toolUnavailable?: true;
  readonly installationTool?: string;
  /** The runner that could not work, so the next process can learn it
   * too. */
  readonly runner?: string;
  /** When that runner may work again: the harness's time, or the default
   * counted from the refusal. */
  readonly retryAtMs?: number;
  readonly account?: AccountRefusal;
  /** That runner's sign-in at the refusal. Another one may be another account,
   * of which the refusal says nothing. */
  readonly stamp?: string;
}

export type Held =
  /** The hub was asked, or is about to be. */
  | { readonly phase: "claiming"; readonly offer: Offer; readonly claim: Claim }
  /** The hub granted the attempt, and nothing was started for it. */
  | {
      readonly phase: "granted";
      readonly offer: Offer;
      readonly grant: Grant;
      /** What a Linear claim has written, so that the next host can take it
       * back when this one was killed. */
      readonly claim?: ClaimRecord;
      readonly workspace?: WorkspacePreparation | undefined;
    }
  /** The harness may run. Until `process` is written it has no order. */
  | {
      readonly phase: "launched";
      readonly offer: Offer;
      readonly grant: Grant;
      readonly process?: ProcessName;
      readonly workspace?: WorkspacePreparation | undefined;
      /** The claim, kept through the launch so a refusal or a host shutdown
       * that ends the worker can take it back. */
      readonly claim?: ClaimRecord;
      /** A runner or claimed issue refusal, kept so the
       * next host can take back any claim and tell the Hub. */
      readonly refused?: Refused;
    }
  /** Nothing of the attempt runs any more, and the hub is to be told. */
  | {
      readonly phase: "ending";
      readonly offer: Offer;
      readonly grant: Grant;
      readonly reason: ReleaseReason;
      /** When a request limit lets the work go on, on the Hub's clock. */
      readonly retryAtMs?: number | undefined;
      /** What the attempt used, if no report of it was made. */
      readonly measured?: Measured | undefined;
      /** The directory identity and what the dispatcher knows of its exit. */
      readonly cleanup?: CleanupNote | undefined;
    }
  /** No slot is held. A local cleanup and possibly a release receipt are owed. */
  | {
      readonly phase: "cleanup";
      readonly offer: Offer;
      readonly grant: Grant;
      readonly cleanup: CleanupNote;
      readonly reason: ReleaseReason;
      readonly retryAtMs?: number | undefined;
      readonly releasedAtMs?: number | undefined;
      /** The Hub lapses this lease. The cleanup sweep makes no release call. */
      readonly waitForLapse?: true;
    };

/** Keep the claim and workspace with the launch. */
export const launchedHeld = (
  offer: Offer,
  grant: Grant,
  claim: ClaimRecord | undefined,
  workspace?: WorkspacePreparation,
): Extract<Held, { phase: "launched" }> => ({
  phase: "launched",
  offer,
  grant,
  workspace,
  ...(claim ? { claim } : {}),
});

const PHASES = ["claiming", "granted", "launched", "ending", "cleanup"];

class SlotError extends Error {}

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

function openSlot(path: string) {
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

/** One file for each attempt in `directory`. `earlier` is the only file of a
 * dispatcher that held one attempt at a time, and may still hold it. */
export function openSlots(directory: string, earlier: string) {
  function files(): string[] {
    try {
      return readdirSync(directory)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  return {
    /** A place for a new attempt. Nothing is on disk until it is written. */
    open: (): Slot => openSlot(join(directory, `${randomId()}.json`)),
    /** The attempts that an earlier process held. */
    held: (): Slot[] =>
      [earlier, ...files()].map(openSlot).filter((slot) => {
        const held = slot.read();
        return held !== undefined && held.phase !== "cleanup";
      }),
    /** Released attempts whose directories may remain. */
    cleanup: (): Slot[] =>
      [earlier, ...files()]
        .map(openSlot)
        .filter((slot) => slot.read()?.phase === "cleanup"),
  };
}

export type Slots = ReturnType<typeof openSlots>;
