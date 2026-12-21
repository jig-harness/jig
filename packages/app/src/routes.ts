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
export type Route = {
  section: Section;
  epicId?: string;
  /** The selected record: a `workId`, or an `inboxId` in the Inbox. */
  workId?: string;
  hostId?: string;
};

function subject(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return /^[A-Za-z0-9._:/-]{1,128}$/.test(decoded) ? decoded : undefined;
}

export function relayRoute(hash: string): Route {
  const [path = ""] = hash.replace(/^#/, "").split("?");
  const [view, second, third] = path.split("/");
  if (view === "health") {
    const hostId = subject(second);
    return { section: view, ...(hostId ? { hostId } : {}) };
  }
  const section = SECTIONS.find((name) => name === view) ?? "work";
  const epicId = view === "epic" ? subject(second) : undefined;
  const workId = view === "epic" ? subject(third) : subject(second);
  return {
    section,
    ...(epicId ? { epicId } : {}),
    ...(workId ? { workId } : {}),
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
