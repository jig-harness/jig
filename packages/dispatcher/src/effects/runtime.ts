// Scope: whether a worker that this host started can still run. Only a restart
// of its machine proves that it cannot: a worker can leave the process group,
// the session and the control group it was started in, so finding those empty
// says nothing.
import { existsSync, readFileSync } from "node:fs";

/** Where a launch was handed over. Its worker runs there and nowhere else. */
export interface Place {
  readonly machine: string;
  readonly boot: string;
}

export interface Runtime {
  /** Where this process runs, if a later one could tell. */
  readonly here: () => Place | undefined;
  /** Whether nothing that was started at `place` can still run. */
  readonly ended: (place: Place) => boolean;
}

export const isPlace = (value: unknown): value is Place => {
  const { machine, boot } = (value ?? {}) as Record<string, unknown>;
  return typeof machine === "string" && typeof boot === "string";
};

const LINUX = {
  machine: "/etc/machine-id",
  boot: "/proc/sys/kernel/random/boot_id",
};

/** Linux as systemd sets it up. Elsewhere `here` knows nothing. */
export function linuxRuntime(files = LINUX): Runtime {
  function here(): Place | undefined {
    if (!existsSync(files.machine) || !existsSync(files.boot)) return undefined;
    const read = (path: string) => readFileSync(path, "utf8").trim();
    return { machine: read(files.machine), boot: read(files.boot) };
  }

  return {
    here,
    ended({ machine, boot }) {
      const now = here();
      return now?.machine === machine && now.boot !== boot;
    },
  };
}
