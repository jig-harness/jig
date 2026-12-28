// Scope: what an isolated agent may find around it, looked up from inside the
// isolation it is about to be started in. Every property is read from the
// system as it is there, never from a setting or an earlier answer, and the
// first one that does not hold is named. The harness says what it meant to
// build; anything more than that refuses the launch.
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isolatedEnvProblem } from "./agent-env.ts";
import { askGateway } from "./model-gateway.ts";
import { errorName } from "./refusal.ts";
import { closed, listOf, oneOf, type Read, text } from "./shape.ts";
import { TOOL_IDS } from "./tools.ts";
import { isWithin } from "./trusted-file.ts";

/** The directory of the isolation's own files. */
const OWN = "/run/jig";
export const HARNESS = `${OWN}/harness`;
export const GATEWAY = `${OWN}/model.sock`;
export const OBJECTS = `${OWN}/objects`;

const ACCESS = [
  "read-only",
  /** Read-only, and other file systems below it are, too. */
  "system",
  "writable",
  /** A new empty file system in memory, gone with the isolation. */
  "scratch",
  "processes",
  "devices",
] as const;

const path = text(/^\/[^\0]{0,4095}$/);

export const EXPECTED = closed(
  {
    tool: oneOf(TOOL_IDS),
    /** Everything that is mounted, and how. */
    places: listOf(
      closed(
        { at: path, access: oneOf(ACCESS) },
        /** Which file of the host it shows, where it shows one. */
        { shows: text(/^\d+:\d+$/) },
      ),
      1,
    ),
    /** The system's links at the top, such as `/bin`. */
    links: listOf(path),
    /** Places of the person and of the host that must not be there. */
    privatePlaces: listOf(path),
    /** The namespaces the harness itself is in. */
    namespaces: listOf(text(/^[a-z_]+:\[\d+\]$/), 1),
    /** The forges' addresses, none of which may be reached. */
    forges: listOf(text(/^[^\s]{1,260}$/)),
  },
  {
    opencodeConfig: text(/^/),
    path: text(/^\/[^\0]{0,65535}$/),
  },
);
export type Expected = Read<typeof EXPECTED>;
export type Place = Expected["places"][number];

/** The namespaces an agent must not share with the harness. */
const NAMESPACES = ["cgroup", "ipc", "mnt", "net", "pid", "user", "uts"];
export const namespacesHere = (): string[] =>
  NAMESPACES.map((name) => readlinkSync(`/proc/self/ns/${name}`));

/** A file's own identity, the same wherever the file is mounted. */
export function identityAt(at: string): string {
  const { dev, ino } = statSync(at, { bigint: true });
  return `${dev}:${ino}`;
}

/** The devices bubblewrap makes, by the number that says what each is; none leads to a disk, a memory or another process. */
const DEVICES: Readonly<Record<string, number>> = {
  null: 0x103,
  zero: 0x105,
  full: 0x107,
  random: 0x108,
  urandom: 0x109,
  tty: 0x500,
};
const TERMINALS = "/dev/pts";
/** What else is in the directory: links to the process's own files, and empty directories. */
const IN_DEV = [
  "core",
  "fd",
  "ptmx",
  "pts",
  "shm",
  "stderr",
  "stdin",
  "stdout",
];
const GATEWAY_MS = 5_000;
/**
 * An address that is neither a forge's nor a model's. RFC 6761 (6.4) reserves
 * `.invalid`, so no host ever has the name. Looking up a reserved name could
 * still send a question to a resolver; a label above the 63 octets that
 * RFC 1035 (2.3.4) allows fits in no question, so nothing leaves the machine
 * even when the way out admits every address.
 */
export const UNRELATED = `${"neither-a-forge-nor-a-model".repeat(3)}.invalid:443`;

interface Mounted {
  readonly at: string;
  readonly isReadOnly: boolean;
  readonly type: string;
}

/** Every mount there is, as the kernel lists it. */
function mounted(): Mounted[] {
  const lines = readFileSync("/proc/self/mountinfo", "utf8").trimEnd();
  return lines.split("\n").map((line) => {
    const [own = "", system = ""] = line.split(" - ");
    const [, , , , at = "", options = ""] = own.split(" ");
    return {
      at: at.replace(/\\([0-7]{3})/g, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 8)),
      ),
      isReadOnly: options.split(",").includes("ro"),
      type: system.split(" ")[0] ?? "",
    };
  });
}

/** The kinds of file system that can only be a new one. */
const TYPES: Partial<Record<Place["access"], string>> = {
  scratch: "tmpfs",
  processes: "proc",
  devices: "tmpfs",
};

/** What is wrong with the mount at `at` below `/dev`, or undefined; what a device is, deviceProblem says. */
function mountInDevProblem({ at, type }: Mounted): string | undefined {
  if (at === TERMINALS)
    return type === "devpts" ? undefined : `${at} is not a new file system`;
  return Object.hasOwn(DEVICES, at.slice("/dev/".length))
    ? undefined
    : `${at} is mounted`;
}

/** The first entry of `/dev` that is not what it should be, mounted or not. */
function deviceProblem(): string | undefined {
  const stray = readdirSync("/dev").find(
    (name) => !IN_DEV.includes(name) && !Object.hasOwn(DEVICES, name),
  );
  if (stray !== undefined) return `/dev/${stray} is there`;
  const other = Object.keys(DEVICES).find((name) => {
    const stat = lstatSync(join("/dev", name));
    return !stat.isCharacterDevice() || stat.rdev !== DEVICES[name];
  });
  return other && `/dev/${other} is another device`;
}

function mountProblem(
  mount: Mounted,
  places: readonly Place[],
): string | undefined {
  const { at, isReadOnly, type } = mount;
  const place = places.find((one) => one.at === at);
  if (place === undefined) {
    if (isWithin("/dev", at)) return mountInDevProblem(mount);
    const isExpected =
      isReadOnly &&
      places.some((one) => one.access === "system" && isWithin(one.at, at));
    return isExpected ? undefined : `${at} is mounted`;
  }
  const expected = TYPES[place.access];
  if (expected !== undefined)
    return type === expected ? undefined : `${at} is not a new file system`;
  if (place.shows !== undefined && identityAt(at) !== place.shows)
    return `${at} is not what the harness put there`;
  return isReadOnly || place.access === "writable"
    ? undefined
    : `${at} can be written`;
}

const leadsTo = (at: string, places: readonly Place[]): boolean =>
  places.some((place) => place.at !== at && isWithin(at, place.at));

/** The first entry below the new directory `dir` that leads to no expected place. */
function strayBelow(dir: string, expected: Expected): string | undefined {
  for (const name of readdirSync(dir)) {
    const at = join(dir, name);
    const place = expected.places.find((one) => one.at === at);
    if (place === undefined && !leadsTo(at, expected.places)) {
      if (expected.links.includes(at)) continue;
      return at;
    }
    if (place !== undefined && place.access !== "scratch") continue;
    const stray = strayBelow(at, expected);
    if (stray !== undefined) return stray;
  }
  return undefined;
}

function viewProblem(expected: Expected): string | undefined {
  const { places } = expected;
  const found = mounted();
  for (const mount of found) {
    const problem = mountProblem(mount, places);
    if (problem !== undefined) return problem;
  }
  for (const { at } of places) {
    const count = found.filter((mount) => mount.at === at).length;
    if (count !== 1) return `${at} is mounted ${count} times`;
  }
  const device = deviceProblem();
  if (device !== undefined) return device;
  const stray = strayBelow("/", expected);
  return stray === undefined ? undefined : `${stray} is there`;
}

/** Whether anything is at `at`; a place that cannot be asked about counts as there. */
function isThere(at: string): boolean {
  try {
    lstatSync(at);
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes(errorName(error));
  }
}

/** A directory made only to hold an expected place was looked through already. */
const privateProblem = ({ places, privatePlaces }: Expected) => {
  const seen = privatePlaces.find((at) => !leadsTo(at, places) && isThere(at));
  return seen === undefined ? undefined : `${seen} can be reached`;
};

function processProblem({ namespaces }: Expected): string | undefined {
  const shared = namespacesHere().find((here) => namespaces.includes(here));
  if (shared !== undefined)
    return `the ${shared.split(":")[0]} namespace is the host's`;
  const status = readFileSync("/proc/self/status", "utf8");
  if (/^Cap(?:Inh|Prm|Eff|Bnd|Amb):\s*0*[1-9a-f]/m.test(status))
    return "a capability is left";
  return /^NoNewPrivs:\s*1$/m.test(status)
    ? undefined
    : "a program could gain privileges";
}

/** Only the loopback interface is there, and the one way out refuses every forge and an address that is none. */
async function networkProblem({
  forges,
}: Expected): Promise<string | undefined> {
  const devices = readFileSync("/proc/net/dev", "utf8").split("\n").slice(2);
  const others = devices
    .map((line) => line.split(":")[0]?.trim() ?? "")
    .filter((name) => name !== "" && name !== "lo");
  if (others.length > 0) return `the interface ${others[0]} is there`;
  for (const forge of forges) {
    const status = await askGateway(GATEWAY, forge, GATEWAY_MS);
    if (status !== "403")
      return `the way out does not refuse the forge at ${forge}`;
  }
  // A way out that refused the forges alone would still lead anywhere else.
  return (await askGateway(GATEWAY, UNRELATED, GATEWAY_MS)) === "403"
    ? undefined
    : `the way out does not refuse an address that is no forge (${UNRELATED})`;
}

const environmentProblem = ({
  tool,
  opencodeConfig,
  path,
}: Expected): string | undefined =>
  isolatedEnvProblem(process.env, tool, opencodeConfig, path);

const PROPERTIES = [
  ["process boundary", processProblem],
  ["file system view", viewProblem],
  ["private places", privateProblem],
  ["environment", environmentProblem],
  ["network", networkProblem],
] as const;

/** What the isolation around this process does not hold, with the property's name, or undefined when all of it holds. */
export async function isolationProblem(
  expected: Expected,
): Promise<string | undefined> {
  for (const [name, problemIn] of PROPERTIES) {
    try {
      const problem = await problemIn(expected);
      if (problem !== undefined) return `${name}: ${problem}`;
    } catch (error) {
      return `${name}: it cannot be checked (${errorName(error)})`;
    }
  }
  return undefined;
}

export const VERIFIED = `isolation verified: ${PROPERTIES.map(([name]) => name).join(", ")}`;
