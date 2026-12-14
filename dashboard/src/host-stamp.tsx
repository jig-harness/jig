/**
 * Host stamp badge and URL scheme guard for multi-host hub views.
 *
 * Every fact reported through the hub carries its reporting host (`host` /
 * `hostName`) so a person reading one page across several machines always
 * sees which host reported each card. `safeHref` ensures untrusted URLs
 * from reported records only link to `http:` or `https:` addresses.
 */
import { Server } from "lucide-react";

const SAFE_URL = /^https?:\/\//i;

/** Returns `url` only when it uses an `http:` or `https:` scheme; otherwise `null`. */
export function safeHref(url: string | null | undefined): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  return SAFE_URL.test(trimmed) ? trimmed : null;
}

/** Display label for a host-stamped fact; `null` on single-host facts. */
export function hostLabel(item: {
  host?: string | undefined;
  hostName?: string | undefined;
}): string | null {
  const label = item.hostName ?? item.host;
  return typeof label === "string" && label.trim() !== "" ? label : null;
}

/** Compact chip stamping a card or row with its reporting host. */
export function HostStamp({ host }: { host: string | null | undefined }) {
  if (!host) return null;
  return (
    <span
      className="chip hostStamp"
      data-host={host}
      title={`Reported by host ${host}`}
    >
      <Server aria-hidden="true" className="ic" />
      {host}
    </span>
  );
}
