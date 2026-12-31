// Scope: the bubblewrap command used to start a managed agent. The installer
// probes the same namespace flags and system mounts without attempt files.
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { sep } from "node:path";
import type { Place } from "./isolation-check.ts";

export const AGENT_HOME = "/run/jig/home";

/** Taken from the system's own directory, and only while root alone can change it. */
export const BUBBLEWRAP = "/usr/bin/bwrap";

/** util-linux's `setpriv`, at its one fixed place: nothing is looked up on PATH. */
export const SETPRIV = "/usr/bin/setpriv";

/** The system's files that programs need to start, name a user, check a certificate and tell the time. */
const SYSTEM_FILES = [
  "/etc/alternatives",
  "/etc/group",
  "/etc/ld.so.cache",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/ssl/certs",
];
const SYSTEM_TOPS = ["/bin", "/lib", "/lib32", "/lib64", "/sbin"];

/** What is put into the isolation: a place, and the host's path it shows when it shows one. */
export interface Shown extends Place {
  readonly from?: string;
}

const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();

/** The system's own directories at the top: as links where the host has links. */
export function systemTops(): { links: string[]; shown: Shown[] } {
  const there = SYSTEM_TOPS.filter((path) => existsSync(path));
  return {
    links: there.filter(isLink),
    shown: ["/usr", ...there.filter((path) => !isLink(path))].map((at) => ({
      at,
      access: "system",
      from: at,
    })),
  };
}

/** The host files and kernel mounts used by each managed tool. */
export function systemMounts(): Shown[] {
  return [
    ...SYSTEM_FILES.filter(existsSync).map(
      (at): Shown => ({ at, from: at, access: "read-only" }),
    ),
    { at: "/proc", access: "processes" },
    { at: "/dev", access: "devices" },
    { at: "/tmp", access: "scratch" },
  ];
}

const depth = ({ at }: Place): number => at.split(sep).length;

function mountArgs({ at, access, from }: Shown): string[] {
  if (access === "processes") return ["--proc", at];
  if (access === "devices") return ["--dev", at];
  if (from === undefined) return ["--tmpfs", at];
  return [access === "writable" ? "--bind" : "--ro-bind", from, at];
}

/** The arguments that build the isolation, up to the program to start in it. */
export const bubblewrapArgs = (
  links: readonly string[],
  shown: readonly Shown[],
  cwd: string,
): string[] => [
  "--unshare-all",
  "--unshare-user",
  "--disable-userns",
  "--die-with-parent",
  ...["--cap-drop", "ALL"],
  ...links.flatMap((at) => ["--symlink", readlinkSync(at), at]),
  // A place inside another one is put there after it.
  ...shown.toSorted((a, b) => depth(a) - depth(b)).flatMap(mountArgs),
  ...["--remount-ro", "/"],
  ...["--chdir", cwd],
];

/** Exercise the managed agent's isolation before any attempt files exist. */
export function isolationProbeCommand(bwrap = BUBBLEWRAP): string[] {
  const { links, shown } = systemTops();
  const mounts: Shown[] = [
    ...shown,
    ...systemMounts(),
    { at: AGENT_HOME, access: "scratch" },
  ];
  return [bwrap, ...bubblewrapArgs(links, mounts, "/"), "--", "/bin/true"];
}
