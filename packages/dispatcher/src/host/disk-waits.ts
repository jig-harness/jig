// Scope: what this host does while its disk refuses a write that an attempt
// needs. The attempt keeps what it has, its workspace too, and makes the same
// write again until the disk takes it. The host takes no new work meanwhile.
import { diskRefusal } from "../disk-refusal.ts";
import { pause } from "./lease.ts";

const RETRY_MS = 5_000;
/** The longest pause between two tries. One may ask the forge again. */
const LONGEST_MS = 30_000;

/** Whose write it is. An offer has no attempt yet. */
interface Writer {
  readonly workId: string;
  readonly attempt?: number;
}

export interface DiskWaits {
  /** Make a write that may be made again, as often as it takes. False when
   * `signal` ended first, without which only the host's end does. A write that
   * goes on with other things tells `taken` once the disk took what it needs. */
  readonly until: (
    writer: Writer,
    write: (taken: () => void) => unknown,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  /** Make a write that the attempt can go on without. */
  readonly once: (writer: Writer, write: () => void) => void;
  /** The works whose writes wait now. */
  readonly waiting: () => readonly { workId: string; code: string }[];
  /** The leases whose output is still in the attempt's directory, because it
   * could not be moved out of it. That directory stays. */
  readonly unmoved: Set<string>;
}

/** `changed` is told when the first write begins to wait and when none does
 * any more. */
export function diskWaits(
  log: (event: string, details?: object) => void,
  changed: () => void,
  ending: AbortSignal,
  sleep: typeof pause = pause,
): DiskWaits {
  const waits = new Map<object, { workId: string; code: string }>();
  const named = ({ workId, attempt }: Writer) => ({
    workId,
    ...(attempt === undefined ? {} : { attempt }),
  });

  return {
    async until(writer, write, signal = ending) {
      const mine = {};
      let waitMs = RETRY_MS;
      const taken = () => {
        if (!waits.delete(mine)) return;
        log("disk-takes-writes", named(writer));
        waitMs = RETRY_MS;
        changed();
      };
      try {
        for (;;)
          try {
            await write(taken);
            taken();
            return true;
          } catch (error) {
            const code = diskRefusal(error);
            if (!code) throw error;
            if (signal.aborted) {
              log("disk-wait-ended", { ...named(writer), code });
              return false;
            }
            if (!waits.has(mine)) {
              log("waiting-for-disk", { ...named(writer), code });
              waits.set(mine, { workId: writer.workId, code });
              changed();
            }
            await sleep(waitMs, signal);
            waitMs = Math.min(waitMs * 2, LONGEST_MS);
          }
      } finally {
        if (waits.delete(mine)) changed();
      }
    },
    once(writer, write) {
      try {
        write();
      } catch (error) {
        const code = diskRefusal(error);
        if (!code) throw error;
        log("disk-refused", { ...named(writer), code });
      }
    },
    waiting: () => [...waits.values()],
    unmoved: new Set(),
  };
}
