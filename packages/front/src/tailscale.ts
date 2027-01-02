// Scope: who Tailscale itself says is at the other end of a connection. Only
// its answer about the connecting address and port counts, never a header.
import type { Socket } from "node:net";
import os from "node:os";

/** A browser waits for the answer, so a stuck Tailscale must not hold it. */
const WAIT_MS = 2_000;

interface Device {
  readonly Node?: { readonly StableID?: unknown; readonly Tags?: unknown };
  readonly UserProfile?: { readonly LoginName?: unknown };
}

/** The device Tailscale knows at an address, or undefined when it knows none,
 * fails or does not answer in time. */
export async function deviceAt(
  socketPath: string,
  address: string,
  port: number,
): Promise<Device | undefined> {
  const at = address.includes(":")
    ? `[${address}]:${port}`
    : `${address}:${port}`;
  try {
    const reply = await fetch(
      `http://local-tailscaled.sock/localapi/v0/whois?addr=${encodeURIComponent(at)}`,
      { unix: socketPath, signal: AbortSignal.timeout(WAIT_MS) },
    );
    return reply.ok ? ((await reply.json()) ?? undefined) : undefined;
  } catch (error) {
    console.error(`jig-front: Tailscale gave no answer: ${String(error)}`);
    return undefined;
  }
}

/** The person signed in on a device, with the device that says so. A tagged
 * device belongs to nobody. */
function personOn(device: Device | undefined) {
  const id = device?.Node?.StableID;
  const tags = device?.Node?.Tags ?? [];
  const name = device?.UserProfile?.LoginName;
  if (typeof id !== "string" || !id) return undefined;
  if (!Array.isArray(tags) || tags.length > 0) return undefined;
  // It goes into a header, so nothing that could end one.
  if (typeof name !== "string" || !/^[\x21-\x7e]+$/.test(name))
    return undefined;
  return { name, key: `${id} ${name}` };
}

/** Tailscale also answers for an IPv4 address written as an IPv6 one. */
const asIPv4 = (address: string) => address.replace(/^::ffff:(?=\d+\.)/i, "");

const BYTE = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_END = new RegExp(`:${[BYTE, BYTE, BYTE, BYTE].join("\\.")}$`);

/** The eight groups of an IPv6 address without a zone, or undefined for
 * anything that is not exactly one. */
function eightGroups(text: string): readonly string[] | undefined {
  // An IPv4 address at the end stands for the last two groups.
  const [before = [], after, ...more] = text
    .replace(IPV4_END, (_, ...bytes) => {
      const hex = Buffer.from(bytes.slice(0, 4).map(Number)).toString("hex");
      return `:${hex.slice(0, 4)}:${hex.slice(4)}`;
    })
    .split("::")
    .map((half) => (half ? half.split(":") : []));
  const gap = Math.max(1, 8 - before.length - (after?.length ?? 0));
  const groups = after
    ? [...before, ...Array<string>(gap).fill("0"), ...after]
    : before;
  const proper =
    more.length === 0 &&
    groups.length === 8 &&
    groups.every((group) => /^[\da-f]{1,4}$/i.test(group));
  return proper ? groups : undefined;
}

/** One spelling for an address that can be written in several, or undefined for
 * anything that is not exactly one address. An IPv4 address becomes the IPv6
 * one that means the same, and the zone, which only names a network card, goes.
 * It takes what `isIP` of `node:net` takes: an installed front may not load that
 * module, and Bun's `URL` throws on some proper addresses. */
function oneSpelling(address: string): string | undefined {
  // Only an IPv6 address can have a zone.
  const text = /^\d+\./.test(address)
    ? `::ffff:${address}`
    : address.replace(/%[\da-z.:-]+$/i, "");
  return eightGroups(text)
    ?.map((group) => Number.parseInt(group, 16))
    .join(":");
}

/** The reason in the log already: a page asks again and again. */
let logged: string | undefined;

/** This machine's own addresses at this moment, or undefined when the system
 * does not tell them. */
function ownAddresses(): readonly string[] | undefined {
  try {
    const own = Object.values(os.networkInterfaces()).flatMap(
      (all) => all ?? [],
    );
    logged = undefined;
    return own.map(({ address }) => address);
  } catch (error) {
    const reason = String(error);
    if (reason !== logged)
      console.error(
        `jig-front: nobody gets in, because this machine's network addresses can't be read: ${reason}. A service unit with RestrictAddressFamilies must allow AF_NETLINK.`,
      );
    logged = reason;
    return undefined;
  }
}

/** Every account on this machine connects from the machine's own address, and
 * Tailscale would name the machine's owner for all of them. Without one proper
 * address, or without the machine's own to compare it with, the answer is no. */
export function isAnotherDevice(address: string | undefined): boolean {
  const from = oneSpelling(address ?? "");
  if (from === undefined) return false;
  const own = ownAddresses();
  return own !== undefined && !own.some((one) => oneSpelling(one) === from);
}

/** Asks for every request, so a device that was removed, tagged or given to
 * someone else loses its open connections too. The answer to a connection's
 * first request decides whose it is, however late it comes: an address that
 * moved on does not take the connection along. */
export function personByConnection(socketPath: string) {
  const firsts = new WeakMap<object, ReturnType<typeof ask>>();
  const ask = async (address: string, port: number) =>
    personOn(await deviceAt(socketPath, address, port));
  return async ({
    socket,
  }: {
    readonly socket: Pick<Socket, "remoteAddress" | "remotePort">;
  }): Promise<string | undefined> => {
    const { remoteAddress, remotePort } = socket;
    if (!remoteAddress || !remotePort) return undefined;
    if (!isAnotherDevice(remoteAddress)) return undefined;
    const answer = ask(asIPv4(remoteAddress), remotePort);
    const first = firsts.get(socket) ?? answer;
    firsts.set(socket, first);
    const [owner, person] = await Promise.all([first, answer]);
    return owner && owner.key === person?.key ? person.name : undefined;
  };
}
