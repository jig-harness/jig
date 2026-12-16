/**
 * The page's one query string: which view it shows and which window and filters
 * the log shows, beside the `token` and `theme` it was opened with, so a phone's
 * view is a link a laptop can open. A change replaces the address; it adds no
 * history entry.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CARD_FILTER_PARAMS,
  type CardFilter,
  cardFilterPairs,
  DEFAULT_QUEUE_GROUPING,
  QUEUE_GROUPINGS,
  type QueueGrouping,
  readCardFilter,
} from "./facets.ts";
import { instantOf } from "./format.ts";

export const PRESETS = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
] as const;

export type Preset = (typeof PRESETS)[number]["id"];

/**
 * The page's views, one per question, each with the key that goes to it after
 * `g`: what is safe to merge, what needs a person, what is running, account
 * capacity, what is coming, how it went, and how to read the page.
 */
export const VIEWS = [
  { id: "work", label: "Work", key: "w" },
  { id: "merge", label: "Merge", key: "m" },
  { id: "needs", label: "Inbox", key: "n" },
  { id: "running", label: "Running", key: "r" },
  { id: "capacity", label: "Health", key: "c" },
  { id: "queue", label: "Queue", key: "q" },
  { id: "history", label: "History", key: "h" },
  { id: "help", label: "Help", key: null },
] as const;

export type ViewId = (typeof VIEWS)[number]["id"];

/** The four top-level Relay navigation tabs. */
export type RelayTabId = "work" | "merge" | "inbox" | "health";

/** Which Relay primary tab owns `view`, or `null` for administrative/diagnostic views. */
export function relayTabOf(view: ViewId): RelayTabId | null {
  switch (view) {
    case "work":
    case "running":
    case "queue":
      return "work";
    case "merge":
      return "merge";
    case "needs":
      return "inbox";
    case "capacity":
      return "health";
    default:
      return null;
  }
}

/** The views whose cards the view's own filter narrows; History's log has its own filters. */
export const FILTERED_VIEWS: ReadonlySet<ViewId> = new Set([
  "merge",
  "needs",
  "running",
  "queue",
]);

/** Aliases accepted in `?view=` and `#hash` routes for backwards compatibility and Relay URLs. */
const RENAMED: ReadonlyMap<string, ViewId> = new Map([
  ["now", "needs"],
  ["inbox", "needs"],
  ["health", "capacity"],
]);

/** A named window, or `range` when `from` or `to` names one. */
export type WindowChoice = Preset | "range";

export interface LogFilter {
  window: WindowChoice;
  /** As a `datetime-local` control gives it: a time on the host's clock. */
  from: string;
  to: string;
  repo: string;
  stage: string;
  account: string;
  class: string;
  reason: string;
  /** A closing-report cause the ended rows name. */
  cause: string;
  /** Who wrote the ended rows' closing reports; `none` for runs that left none. */
  by: string;
  /** One piece of work, as the rows name it (`PR #12`, `ENG-4`): its page of runs. */
  target: string;
}

const TEXT_FIELDS = [
  "repo",
  "stage",
  "account",
  "class",
  "reason",
  "cause",
  "by",
  "target",
] as const;

function presetOf(value: string | null): Preset {
  return PRESETS.find((p) => p.id === value)?.id ?? "today";
}

/** The filter a query string names; what it leaves out filters nothing. */
export function readFilter(search: string): LogFilter {
  const params = new URLSearchParams(search);
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  return {
    window: from !== "" || to !== "" ? "range" : presetOf(params.get("window")),
    from,
    to,
    repo: params.get("repo") ?? "",
    stage: params.get("stage") ?? "",
    account: params.get("account") ?? "",
    class: params.get("class") ?? "",
    reason: params.get("reason") ?? "",
    cause: params.get("cause") ?? "",
    by: params.get("by") ?? "",
    target: params.get("target") ?? "",
  };
}

/** A filter with a change applied: picking a preset ends a range, and a range ends a preset. */
export function applyPatch(
  filter: LogFilter,
  patch: Partial<LogFilter>,
): LogFilter {
  const next = { ...filter, ...patch };
  if (patch.window !== undefined && patch.window !== "range")
    return { ...next, from: "", to: "" };
  if (patch.from !== undefined || patch.to !== undefined)
    return { ...next, window: "range" };
  return next;
}

/** Each value as it reads in the address: a space as `+`, slashes and colons left as they are. */
function encoded(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, "+")
    .replace(/%2F/g, "/")
    .replace(/%3A/g, ":");
}

function filterPairs(filter: LogFilter): Array<[string, string]> {
  const when: Array<[string, string]> =
    filter.window === "range"
      ? [
          ["from", filter.from],
          ["to", filter.to],
        ]
      : [["window", filter.window]];
  const fields = TEXT_FIELDS.map((name): [string, string] => [
    name,
    filter[name],
  ]);
  return [...when, ...fields].filter(([, value]) => value !== "");
}

function queryOf(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${encoded(k)}=${encoded(v)}`).join("&");
}

/** The filter's part of the address, as the page shows it: `?window=7d&repo=example-org/web`. */
export function viewQuery(filter: LogFilter): string {
  return `?${queryOf(filterPairs(filter))}`;
}

/**
 * The filter as `GET /rows` asks for it: a range's times become instants in the
 * host's zone, which the server may not be running in. A time that already
 * names its offset goes as it is.
 */
export function rowsQuery(
  filter: LogFilter,
  timeZone: string | null,
  host: string | null = null,
): string {
  const pairs = filterPairs(filter).map(([name, value]): [string, string] => {
    if ((name !== "from" && name !== "to") || timeZone === null)
      return [name, value];
    return [name, instantOf(value, timeZone) ?? value];
  });
  if (host !== null) pairs.push(["host", host]);
  return queryOf(pairs);
}

const GROUPING_PARAM = "group-by";

/** The whole query string: what the page was opened with, then the filter. */
export function pageQuery(filter: LogFilter, search: string): string {
  const params = new URLSearchParams(search);
  const kept = ["token", "theme", "view", "host", GROUPING_PARAM].flatMap(
    (name): Array<[string, string]> => {
      const value = params.get(name);
      return value === null ? [] : [[name, value]];
    },
  );
  const cards = CARD_FILTER_PARAMS.flatMap((name) =>
    params.getAll(name).map((value): [string, string] => [name, value]),
  );
  return `?${queryOf([...kept, ...filterPairs(filter), ...cards])}`;
}

/** The token the page was opened with. */
export function tokenOf(search: string): string {
  return new URLSearchParams(search).get("token") ?? "";
}

function resolveViewName(name: string | null): ViewId | null {
  if (name === null || name === "") return null;
  const lowered = name.toLowerCase();
  return (
    VIEWS.find((v) => v.id === lowered)?.id ?? RENAMED.get(lowered) ?? null
  );
}

/** Parses a Relay hash route such as `#work`, `#work/79`, `#merge/88`, or `#inbox/46`. */
export function hashRouteOf(hash: string): {
  view: ViewId | null;
  selected: string | null;
  invalidDetail?: true;
} {
  const cleaned = hash.replace(/^#/, "").trim();
  if (cleaned === "") return { view: null, selected: null };
  const slash = cleaned.indexOf("/");
  const segment = slash < 0 ? cleaned : cleaned.slice(0, slash);
  const selected = slash < 0 ? "" : cleaned.slice(slash + 1);
  const view = resolveViewName(segment);
  if (view === null) return { view: null, selected: null };
  if (!selected) return { view, selected: null };
  try {
    return { view, selected: decodeURIComponent(selected) };
  } catch (cause) {
    if (!(cause instanceof URIError)) throw cause;
    return { view, selected: null, invalidDetail: true };
  }
}

/** An explicit detail address stays on its own record as filters and evidence change. */
export function relaySelection<T>(
  rows: readonly T[],
  selected: string | null,
  keyOf: (row: T) => string,
  invalid: boolean,
) {
  if (invalid) return { item: undefined, opened: false };
  if (selected === null) return { item: rows[0], opened: false };
  const item = rows.find((row) => keyOf(row) === selected);
  return { item, opened: item !== undefined };
}

/** The view the address names (`?view=` first, then `#hash`); `null` when it names none, and the page picks one from the line. */
export function viewOf(search: string, hash = ""): ViewId | null {
  const fromQuery = resolveViewName(new URLSearchParams(search).get("view"));
  if (fromQuery !== null) return fromQuery;
  return hashRouteOf(hash).view;
}

/** The view a page opens on when its address names none: Merge while merge now holds anything, else Inbox. */
export function openingView(mergeNow: number): ViewId {
  return mergeNow > 0 ? "merge" : "needs";
}

/**
 * The query string with one parameter set, or left out when `value` is `null`;
 * every other pair stays as it was written.
 */
export function withParam(
  search: string,
  name: string,
  value: string | null,
): string {
  const pairs = search
    .replace(/^\?/, "")
    .split("&")
    .filter((pair) => pair !== "" && !new URLSearchParams(pair).has(name));
  if (value !== null) pairs.push(`${name}=${encoded(value)}`);
  return pairs.length === 0 ? "" : `?${pairs.join("&")}`;
}

/** Sets one parameter of the address in place, preserving hash and adding no history entry. */
export function replaceParam(name: string, value: string | null): void {
  history.replaceState(
    null,
    "",
    `${location.pathname}${withParam(location.search, name, value)}${location.hash}`,
  );
}

/**
 * The view in the address, and how to change it. An address that names none
 * opens on the view `opening` gives once the first line is read, and stays
 * there as later reads arrive: a page never moves under a person.
 * Hash routes (`#work`, `#merge`, `#inbox`, `#health`) stay synchronized too.
 */
export function useView(
  opening: ViewId | null,
): [ViewId, (view: ViewId) => void, string | null, boolean] {
  const [route, setRoute] = useState(() => {
    const view = viewOf(location.search, location.hash);
    const hash = hashRouteOf(location.hash);
    return view === hash.view ? hash : { view, selected: null };
  });
  const [settled, setSettled] = useState<ViewId | null>(null);
  if (route.view === null && settled === null && opening !== null)
    setSettled(opening);

  useEffect(() => {
    const onHash = () => {
      const current = hashRouteOf(location.hash);
      const fromHash = current.view;
      if (fromHash === null) {
        setRoute({ view: viewOf(location.search), selected: null });
        return;
      }
      setRoute(current);
      try {
        history.replaceState(
          null,
          "",
          `${location.pathname}${withParam(location.search, "view", fromHash)}${location.hash}`,
        );
      } catch (cause) {
        if (!(cause instanceof DOMException)) throw cause;
        // Restricted history in sandboxed contexts keeps view selection in memory.
      }
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const change = useCallback((next: ViewId) => {
    setRoute({ view: next, selected: null });
    const nextHash =
      hashRouteOf(location.hash).view !== null ? "" : location.hash;
    try {
      history.replaceState(
        null,
        "",
        `${location.pathname}${withParam(location.search, "view", next)}${nextHash}`,
      );
    } catch (cause) {
      if (!(cause instanceof DOMException)) throw cause;
      // Restricted history in sandboxed contexts keeps view selection in memory.
    }
    window.scrollTo({ top: 0 });
  }, []);
  return [
    route.view ?? settled ?? "needs",
    change,
    route.selected,
    route.invalidDetail === true,
  ];
}

/** The filter in the address, and how to change it. */
export function useFilter(): [LogFilter, (patch: Partial<LogFilter>) => void] {
  const [filter, setFilter] = useState(() => readFilter(location.search));
  const latest = useRef(filter);
  const patch = useCallback((change: Partial<LogFilter>) => {
    const next = applyPatch(latest.current, change);
    latest.current = next;
    setFilter(next);
    history.replaceState(
      null,
      "",
      `${location.pathname}${pageQuery(next, location.search)}${location.hash}`,
    );
  }, []);
  return [filter, patch];
}

/** The grouping the address names for What is coming; the default when it names none the page knows. */
export function queueGroupingOf(search: string): QueueGrouping {
  const named = new URLSearchParams(search).get(GROUPING_PARAM);
  return (
    QUEUE_GROUPINGS.find((grouping) => grouping.id === named)?.id ??
    DEFAULT_QUEUE_GROUPING
  );
}

/** The width below which the page is its phone layout, as `styles.css` draws it. */
const PHONE_WIDTH = "(max-width: 899px)";

function usePhoneWidth(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const query = matchMedia(PHONE_WIDTH);
      query.addEventListener("change", listener);
      return () => query.removeEventListener("change", listener);
    },
    () => matchMedia(PHONE_WIDTH).matches,
    () => false,
  );
}

/** How What is coming is grouped, kept in the address; a phone stays on the default, whatever a shared link says. */
export function useQueueGrouping(): [
  QueueGrouping,
  (grouping: QueueGrouping) => void,
] {
  const [chosen, setChosen] = useState(() => queueGroupingOf(location.search));
  const phone = usePhoneWidth();
  const choose = useCallback((grouping: QueueGrouping) => {
    setChosen(grouping);
    replaceParam(
      GROUPING_PARAM,
      grouping === DEFAULT_QUEUE_GROUPING ? null : grouping,
    );
  }, []);
  return [phone ? DEFAULT_QUEUE_GROUPING : chosen, choose];
}

/** The card filters travel in the page address beside the history filters. */
export function useCardFilters(
  view: ViewId,
): [CardFilter, (filter: CardFilter) => void] {
  const [filter, setFilter] = useState(() => readCardFilter(location.search));
  const replace = useCallback(
    (next: CardFilter) => {
      setFilter(next);
      const params = new URLSearchParams(location.search);
      params.set("view", view);
      for (const name of CARD_FILTER_PARAMS) params.delete(name);
      const query = queryOf([...params, ...cardFilterPairs(next)]);
      history.replaceState(
        null,
        "",
        `${location.pathname}${query ? `?${query}` : ""}${location.hash}`,
      );
    },
    [view],
  );
  return [filter, replace];
}
