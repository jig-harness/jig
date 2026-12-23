// Scope: the Work page's address for the items behind one figure of Last 24
// hours: a machine's attempts of one outcome. The address names the figure, so
// a reload, a shared address and the browser's back button open it again.
import type { WorkListFilter } from "@jig/protocol/contract";
import { type Outcome, outcomes } from "./day-words.ts";
import { relayHref } from "./routes.ts";

export type EndedOn = NonNullable<WorkListFilter["endedOn"]>;

const PARAM = "ended";

function addressOf(hash: string) {
  const [path = "", query = ""] = hash.slice(1).split("?", 2);
  return { path, params: new URLSearchParams(query) };
}

/** The Work page listing the items of a figure, or one of them opened. */
export function endedHref({ hostId, outcome }: EndedOn, workId?: string) {
  return `${relayHref("work", workId)}?${PARAM}=${hostId}.${outcome}`;
}

export function endedAtAddress(hash = location.hash): EndedOn | undefined {
  const [hostId = "", outcome] = (
    addressOf(hash).params.get(PARAM) ?? ""
  ).split(".", 2);
  if (!/^[a-f0-9]{32}$/.test(hostId)) return undefined;
  return outcome === "completed" ||
    outcome === "failed" ||
    outcome === "aborted"
    ? { hostId, outcome }
    : undefined;
}

export const sameEnded = (a?: EndedOn, b?: EndedOn): boolean =>
  a?.hostId === b?.hostId && a?.outcome === b?.outcome;

/** Leaves the figure for all work, as a step the back button returns from. */
export function leaveEndedAddress(): void {
  const url = new URL(location.href);
  const { path, params } = addressOf(url.hash);
  params.delete(PARAM);
  url.hash = `${path || "work"}${params.size ? `?${params}` : ""}`;
  try {
    window.history.pushState(window.history.state, "", url);
  } catch {
    // Without history the list still leaves the figure.
  }
}

export const outcomeOf = ({ outcome }: EndedOn): Outcome =>
  outcomes.find((name) => name.toLowerCase() === outcome) ?? "Completed";
