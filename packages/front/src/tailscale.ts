// Scope: who Tailscale itself says is at the other end of a connection. Only
// its answer about the connecting address and port counts, never a header.
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";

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

/** Every account on this machine connects from the machine's own address, and
 * Tailscale would name the machine's owner for all of them. */
function isThisMachine(address: string): boolean {
  return Object.values(networkInterfaces()).some((addresses) =>
    addresses?.some((own) => own.address === address),
  );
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
    // Tailscale also answers for an IPv4 address written as an IPv6 one.
    const address = remoteAddress.replace(/^::ffff:(?=\d+\.)/i, "");
    if (isThisMachine(address)) return undefined;
    const answer = ask(address, remotePort);
    const first = firsts.get(socket) ?? answer;
    firsts.set(socket, first);
    const [owner, person] = await Promise.all([first, answer]);
    return owner && owner.key === person?.key ? person.name : undefined;
  };
}
