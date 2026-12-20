// Scope: whether a worker that an earlier run of this program started can
// still run. The machine answers it: after a restart nothing from before runs,
// and a service's control group lists every process the service started that
// has not ended. No answer means nobody knows.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where a launch was handed over. Its worker runs there and nowhere else. */
export interface Place {
  readonly machine: string;
  readonly boot: string;
  /** The service's control group. Without one, only a restart proves an end. */
  readonly unit?: string;
}

export interface Runtime {
  /** Where this process runs, if a later one could tell. */
  readonly here: () => Place | undefined;
  /** Whether nothing that was started at `place` can still run, except for
   * this process itself. */
  readonly ended: (place: Place) => boolean;
}

export const isPlace = (value: unknown): value is Place => {
  const { machine, boot, unit } = (value ?? {}) as Record<string, unknown>;
  return (
    typeof machine === "string" &&
    typeof boot === "string" &&
    (unit === undefined || typeof unit === "string")
  );
};

const LINUX = {
  machine: "/etc/machine-id",
  boot: "/proc/sys/kernel/random/boot_id",
  group: "/proc/self/cgroup",
  groups: "/sys/fs/cgroup",
};

/** Linux as systemd runs it. Elsewhere `here` knows nothing. */
export function linuxRuntime(files = LINUX, self = process.pid): Runtime {
  const read = (path: string) => readFileSync(path, "utf8").trim();

  function here(): Place | undefined {
    const { machine, boot, group } = files;
    if (![machine, boot, group].every((path) => existsSync(path)))
      return undefined;
    // A login session or a container shares its group with other programs.
    const unit = /^0::(\/.+\.service)$/m.exec(read(group))?.[1];
    return {
      machine: read(machine),
      boot: read(boot),
      ...(unit ? { unit } : {}),
    };
  }

  function onlySelf(folder: string): boolean {
    const others = read(join(folder, "cgroup.procs"))
      .split("\n")
      .filter((line) => line !== "" && Number(line) !== self);
    return (
      others.length === 0 &&
      readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .every(({ name }) => onlySelf(join(folder, name)))
    );
  }

  return {
    here,
    ended({ machine, boot, unit }) {
      const now = here();
      if (now?.machine !== machine) return false;
      if (now.boot !== boot) return true;
      // Only version 2 lists a service's processes in this one tree.
      if (!unit || !existsSync(join(files.groups, "cgroup.controllers")))
        return false;
      const folder = join(files.groups, unit);
      try {
        // A group that still has a process cannot be removed.
        return !existsSync(folder) || onlySelf(folder);
      } catch (error) {
        // A part of the group went away meanwhile, so it was not yet at rest.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },
  };
}
