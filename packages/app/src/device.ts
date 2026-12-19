// Scope: what this browser is, for the rules that differ on a phone.

/** Narrow or touch-only counts as a phone, so a borrowed small screen gets the stricter rules. */
export const PHONE_QUERY =
  "(max-width: 760px), (pointer: coarse) and (hover: none)";

export function isPhone(): boolean {
  return matchMedia(PHONE_QUERY).matches;
}

export interface PageAddress {
  readonly protocol: string;
  readonly hostname: string;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "::1" ||
    /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host)
  );
}

/**
 * Why a personal credential may not be used from this address, or
 * `undefined` when it may. Anyone who can change a page on a plain HTTP path
 * could read the credential, and a phone has no loopback Hub to trust.
 */
export function transportFault(
  page: PageAddress,
  phone: boolean,
): string | undefined {
  if (page.protocol === "https:") return undefined;
  if (phone) return "Open Relay over HTTPS to send from a phone.";
  return isLoopback(page.hostname)
    ? undefined
    : "Open Relay over HTTPS or from this machine's loopback to send.";
}
