const SECTIONS = [
  "work",
  "merge",
  "epic",
  "health",
  "inbox",
  "topics",
  "queue",
  "account",
] as const;
export type Section = (typeof SECTIONS)[number];
/** The tabs of the Inbox. An address without one means all. */
const TABS = ["decisions", "tasks", "merges"] as const;
export type InboxTab = "all" | (typeof TABS)[number];
export type Route = {
  section: Section;
  epicId?: string;
  /** The selected work, Inbox item or topic. Merges uses the pull request's
   * work ID so the address holds while Inbox items come and go. */
  workId?: string;
  /** The number of the question that stands open in its topic. 0 is an address
   * that names none, for example one that was cut short. */
  question?: number;
  /** The list of topics holds the archived ones. */
  archived?: true;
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

function tabOf(query: string, id: string | undefined): InboxTab | undefined {
  // No item of the Inbox has the ID of a pull request.
  if (id?.startsWith("pull:")) return "merges";
  const named = new URLSearchParams(query).get("tab");
  return TABS.find((tab) => tab === named);
}

function topicsRoute(
  topic: string | undefined,
  number: string | undefined,
  query: string,
): Route {
  const workId = subject(topic);
  const question =
    workId && number !== undefined
      ? (/^D([1-9]\d{0,8})$/.exec(number)?.[1] ?? 0)
      : undefined;
  return {
    section: "topics",
    ...(workId ? { workId } : {}),
    ...(question === undefined ? {} : { question: Number(question) }),
    ...(new URLSearchParams(query).get("show") === "archived"
      ? { archived: true }
      : {}),
  };
}

export function relayRoute(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#/, "").split("?");
  const [view, second, third, extra] = path.split("/");
  if (view === "health") {
    const hostId = subject(second);
    return { section: view, ...(hostId ? { hostId } : {}) };
  }
  const section = SECTIONS.find((name) => name === view) ?? "work";
  if (section === "topics")
    return topicsRoute(second, extra === undefined ? third : "", query);
  const epicId = view === "epic" ? subject(second) : undefined;
  const workId = view === "epic" ? subject(third) : subject(second);
  const tab = section === "inbox" ? tabOf(query, workId) : undefined;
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

/** A tab of the Inbox, or an item opened under it. Under Merges that is the
 * work of the pull request. */
export function inboxHref(tab: InboxTab = "all", inboxId?: string): string {
  const href = relayHref("inbox", inboxId);
  return tab === "all" ? href : `${href}?tab=${tab}`;
}

/** The topics, one of them, or one of its questions, as people say its number
 * aloud: D for a decision. */
export function topicsHref(
  topicId?: string,
  { question, archived }: Pick<Route, "question" | "archived"> = {},
): string {
  const at = `${relayHref("topics", topicId)}${
    topicId && question ? `/D${question}` : ""
  }`;
  return archived ? `${at}?show=archived` : at;
}
