// Scope: whether a worker that this host started can still run. A restart of
// the machine proves that it cannot. So does a later run of the same systemd
// service in which nothing but this process is left, but only for a worker
// that was isolated: any other one can leave the service's control group.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where a launch was handed over. Its worker runs there and nowhere else. */
export interface Place {
  readonly machine: string;
  readonly boot: string;
  /** The systemd service and which of its runs this is. */
  readonly unit?: { readonly group: string; readonly invocation: string };
  /** Recorded at launch hand-over when the launch was known to run isolated. */
  readonly isolated?: boolean;
}

export interface Runtime {
  /** Where this process runs, if a later one could tell. */
  readonly here: () => Place | undefined;
  /** What ended at `place`, if nothing that was started there can still run. */
  readonly ended: (place: Place, isolated: boolean) => string | undefined;
}

const isUnit = (value: unknown): value is Place["unit"] => {
  const { group, invocation } = (value ?? {}) as Record<string, unknown>;
  return typeof group === "string" && typeof invocation === "string";
};

export const isPlace = (value: unknown): value is Place => {
  const { machine, boot, unit, isolated } = (value ?? {}) as Record<
    string,
    unknown
  >;
  return (
    typeof machine === "string" &&
    typeof boot === "string" &&
    (unit === undefined || isUnit(unit)) &&
    (isolated === undefined || typeof isolated === "boolean")
  );
};

const LINUX = {
  machine: "/etc/machine-id",
  boot: "/proc/sys/kernel/random/boot_id",
  group: "/proc/self/cgroup",
  groups: "/sys/fs/cgroup",
};

/** The dispatcher moves here to leave the service's cgroup free of processes. */
export const DISPATCHER_SUBGROUP = "dispatcher";

/** This process, and the run of the service that systemd started it in. */
const SELF = { pid: process.pid, invocation: process.env.INVOCATION_ID };

/** Linux as systemd sets it up. Elsewhere `here` knows nothing. */
export function linuxRuntime(files = LINUX, self = SELF): Runtime {
  const read = (path: string) => readFileSync(path, "utf8").trim();

  function unitHere(): Place["unit"] {
    const { invocation } = self;
    if (!invocation || !existsSync(files.group)) return undefined;
    const group = /^0::(\/.+)$/m.exec(read(files.group))?.[1];
    const suffix = `/${DISPATCHER_SUBGROUP}`;
    const service = group?.endsWith(suffix)
      ? group.slice(0, -suffix.length)
      : group;
    // Journal the entire unit, so recovery still checks every sibling group.
    return service?.endsWith(".service")
      ? { group: service, invocation }
      : undefined;
  }

  function here(): Place | undefined {
    if (!existsSync(files.machine) || !existsSync(files.boot)) return undefined;
    const unit = unitHere();
    return {
      machine: read(files.machine),
      boot: read(files.boot),
      ...(unit ? { unit } : {}),
    };
  }

  /** Every process in a control group and in the groups below it. */
  const processesIn = (folder: string): number[] => [
    ...read(join(folder, "cgroup.procs"))
      .split("\n")
      .filter(Boolean)
      .map(Number),
    ...readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) => processesIn(join(folder, name))),
  ];

  /** Systemd may start a service again beside a process that it could not
   * kill, so only the processes themselves say that nothing is left. */
  function aloneIn(group: string): boolean {
    // Only version 2 lists all processes of a service in this one tree.
    if (!existsSync(join(files.groups, "cgroup.controllers"))) return false;
    try {
      const found = processesIn(join(files.groups, group));
      return found.length === 1 && found[0] === self.pid;
    } catch (error) {
      // A group that cannot be read says nothing.
      if ((error as NodeJS.ErrnoException).code) return false;
      throw error;
    }
  }

  return {
    here,
    ended({ machine, boot, unit }, isolated) {
      const now = here();
      if (now?.machine !== machine) return undefined;
      if (now.boot !== boot) return `boot:${boot}`;
      return isolated &&
        unit &&
        now.unit?.group === unit.group &&
        now.unit.invocation !== unit.invocation &&
        aloneIn(unit.group)
        ? `unit:${unit.invocation}`
        : undefined;
    },
  };
}
