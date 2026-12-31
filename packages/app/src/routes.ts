const SECTIONS = [
  "work",
  "merge",
  "epic",
  "health",
  "inbox",
  "queue",
  "account",
] as const;
export type Section = (typeof SECTIONS)[number];
/** The tabs of the Inbox. An address without one means all. */
export type InboxTab = "all" | "decisions" | "tasks";
export type Route = {
  section: Section;
  epicId?: string;
  /** The selected record: a `workId`, or an `inboxId` in the Inbox. */
  workId?: string;
  hostId?: string;
  /** The chosen tab of the Inbox, unless it is the one that holds all. */
  tab?: InboxTab;
};

function subject(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return /^[A-Za-z0-9._:/-]{1,128}$/.test(decoded) ? decoded : undefined;
}

export function relayRoute(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#/, "").split("?");
  const [view, second, third] = path.split("/");
  if (view === "health") {
    const hostId = subject(second);
    return { section: view, ...(hostId ? { hostId } : {}) };
  }
  const section = SECTIONS.find((name) => name === view) ?? "work";
  const epicId = view === "epic" ? subject(second) : undefined;
  const workId = view === "epic" ? subject(third) : subject(second);
  const named = new URLSearchParams(query).get("tab");
  const tab =
    section === "inbox" && (named === "decisions" || named === "tasks")
      ? named
      : undefined;
  return {
    section,
    ...(epicId ? { epicId } : {}),
    ...(workId ? { workId } : {}),
    ...(tab ? { tab } : {}),
  };
}

export function hostHref(hostId?: string): string {
  return hostId ? `#health/${encodeURIComponent(hostId)}` : "#health";
}

export function relayHref(
  section: Section,
  workId?: string,
  epicId?: string,
): string {
  const parts = [section as string];
  if (section === "epic" && epicId) parts.push(encodeURIComponent(epicId));
  if (workId && (section !== "epic" || epicId))
    parts.push(encodeURIComponent(workId));
  return `#${parts.join("/")}`;
}

/** A tab of the Inbox, or an item opened under it. */
export function inboxHref(tab: InboxTab = "all", inboxId?: string): string {
  const href = relayHref("inbox", inboxId);
  return tab === "all" ? href : `${href}?tab=${tab}`;
}
