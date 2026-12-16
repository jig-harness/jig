/**
 * The Relay dashboard shell: top bar with Jig brand logo, primary navigation
 * (Work, Merge, Inbox, Health — horizontal on desktop, fixed bottom bar on
 * phone viewports), administrative/diagnostic links (History, Help), freshness
 * status, client-side host display filter, and upper-right Theme selector.
 */
import {
  Activity,
  ChevronDown,
  GitMerge,
  Inbox,
  Layers,
  Network,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import {
  ALL_HOSTS,
  type HostOption,
  type HostScope,
  hostOptionLabel,
} from "./host-filter.ts";
import { RelayLogo } from "./relay-logo.tsx";
import { ThemeSelector } from "./relay-theme.tsx";
import {
  type LogFilter,
  pageQuery,
  type RelayTabId,
  relayTabOf,
  type ViewId,
  withParam,
} from "./search.ts";
import { type Theme, themeSearch } from "./theme.ts";

const RELAY_PRIMARY_TABS: ReadonlyArray<{
  id: RelayTabId;
  view: ViewId;
  label: string;
  icon: typeof Layers;
  counted?: readonly [string, string];
  badgeTone?: "mint" | "amber";
}> = [
  { id: "work", view: "work", label: "Work", icon: Layers },
  {
    id: "merge",
    view: "merge",
    label: "Merge",
    icon: GitMerge,
    counted: ["ready to merge", "ready to merge"],
    badgeTone: "mint",
  },
  {
    id: "inbox",
    view: "needs",
    label: "Inbox",
    icon: Inbox,
    counted: ["needs you", "need you"],
    badgeTone: "amber",
  },
  { id: "health", view: "capacity", label: "Health", icon: Activity },
];

const ADMIN_VIEWS: ReadonlyArray<{
  view: ViewId;
  label: string;
  counted?: readonly [string, string];
}> = [
  {
    view: "history",
    label: "History",
    counted: ["row in the window", "rows in the window"],
  },
  { view: "help", label: "Help" },
];

const WORK_SUB_VIEWS: ReadonlyArray<{
  view: ViewId;
  label: string;
  counted: readonly [string, string];
}> = [
  { view: "work", label: "All work", counted: ["item", "items"] },
  { view: "running", label: "Running", counted: ["session", "sessions"] },
  { view: "queue", label: "Queue", counted: ["coming", "coming"] },
];

/** Builds a link address for `view`, preserving token, filter, host, and active theme. */
export function viewHref(
  view: ViewId,
  filter: LogFilter,
  theme: Theme,
  search = typeof location === "undefined" ? "" : location.search,
): string {
  return pageQuery(filter, withParam(themeSearch(search, theme), "view", view));
}

function handleViewClick(
  target: ViewId,
  setView: (view: ViewId) => void,
): (event: MouseEvent<HTMLAnchorElement>) => void {
  return (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    setView(target);
  };
}

function CountBadge({
  count,
  counted,
  className = "badge quiet",
}: {
  count: number | undefined;
  counted: readonly [string, string] | undefined;
  className?: string;
}) {
  if (count === undefined || counted === undefined) return null;
  return (
    <>
      <span className={className} aria-hidden="true">
        {count}
      </span>
      <span className="vh">
        , {count} {count === 1 ? counted[0] : counted[1]}
      </span>
    </>
  );
}

function ViewTabLink({
  view,
  label,
  className,
  current,
  count,
  counted,
  filter,
  theme,
  setView,
}: {
  view: ViewId;
  label: string;
  className: string;
  current: boolean;
  count: number | undefined;
  counted?: readonly [string, string] | undefined;
  filter: LogFilter;
  theme: Theme;
  setView: (view: ViewId) => void;
}) {
  return (
    <a
      className={className}
      data-view={view}
      href={viewHref(view, filter, theme)}
      aria-current={current ? "page" : undefined}
      onClick={handleViewClick(view, setView)}
    >
      <span className="viewTabLabel">{label}</span>
      <CountBadge count={count} counted={counted} />
    </a>
  );
}

function primaryBadgeClass(
  tone: "mint" | "amber" | undefined,
  count: number | undefined,
): string {
  if ((count ?? 0) <= 0) return "badge quiet relayBadge";
  return tone === "amber"
    ? "badge relayBadge relayBadgeAmber"
    : "badge relayBadge relayBadgeMint";
}

function HostFilterSelect({
  hosts,
  hostScope,
  setHostScope,
}: {
  hosts: readonly HostOption[];
  hostScope: HostScope;
  setHostScope: (scope: HostScope) => void;
}) {
  if (hosts.length === 0) return null;
  return (
    <label className="relayHostMenu" title="Filter displayed hosts">
      <Network size={16} aria-hidden="true" className="relayHostIcon" />
      <select
        aria-label="Dispatch scope"
        data-host-filter=""
        value={hostScope}
        onChange={(event) => setHostScope(event.currentTarget.value)}
      >
        <option value={ALL_HOSTS}>All dispatches</option>
        {hosts.map((host) => (
          <option key={host.id} value={host.id}>
            {hostOptionLabel(host)}
          </option>
        ))}
      </select>
      <ChevronDown size={15} aria-hidden="true" className="relayHostChevron" />
    </label>
  );
}

export function RelayShell({
  view,
  setView,
  counts,
  filter,
  theme,
  setTheme,
  hosts,
  hostScope,
  setHostScope,
  fresh,
  alarm,
}: {
  view: ViewId;
  setView: (view: ViewId) => void;
  counts: Partial<Record<ViewId, number>>;
  filter: LogFilter;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  hosts: readonly HostOption[];
  hostScope: HostScope;
  setHostScope: (scope: HostScope) => void;
  fresh: ReactNode;
  alarm: boolean;
}) {
  const activeRelayTab = relayTabOf(view);
  return (
    <header className={alarm ? "relayBar strip alarm" : "relayBar strip"}>
      <div className="relayStrip stripIn">
        <a
          href={viewHref("work", filter, theme)}
          className="relayLogo brand"
          aria-label="Jig home"
          onClick={handleViewClick("work", setView)}
        >
          <RelayLogo />
        </a>

        <nav
          className="relayNav views"
          aria-label="Dashboard"
          data-relay-nav=""
        >
          {RELAY_PRIMARY_TABS.map((item) => {
            const Icon = item.icon;
            const n = counts[item.view];
            return (
              <a
                key={item.id}
                className="viewTab relayTab"
                data-relay-tab={item.id}
                data-view={item.view}
                href={viewHref(item.view, filter, theme)}
                aria-current={activeRelayTab === item.id ? "page" : undefined}
                onClick={handleViewClick(item.view, setView)}
              >
                <Icon size={19} aria-hidden="true" className="relayTabIcon" />
                <span className="viewTabLabel">{item.label}</span>
                <CountBadge
                  count={n}
                  counted={item.counted}
                  className={primaryBadgeClass(item.badgeTone, n)}
                />
              </a>
            );
          })}
        </nav>

        <div className="relayUtility">
          <div className="tick" aria-live="polite">
            {fresh}
          </div>
          <nav className="relayAdminNav" aria-label="Diagnostics">
            {ADMIN_VIEWS.map((item) => (
              <ViewTabLink
                key={item.view}
                view={item.view}
                label={item.label}
                className={
                  item.view === "help"
                    ? "viewTab relayAdminTab helpTab"
                    : "viewTab relayAdminTab"
                }
                current={view === item.view}
                count={counts[item.view]}
                counted={item.counted}
                filter={filter}
                theme={theme}
                setView={setView}
              />
            ))}
          </nav>
        </div>

        <div className="relayControls stripTools">
          <HostFilterSelect
            hosts={hosts}
            hostScope={hostScope}
            setHostScope={setHostScope}
          />
          <ThemeSelector theme={theme} setTheme={setTheme} />
        </div>
      </div>
    </header>
  );
}

/** Sub-view switcher inside Work so Running, Queue, and combined Work stay one click apart. */
export function WorkSubNav({
  view,
  setView,
  counts,
  filter,
  theme,
}: {
  view: ViewId;
  setView: (view: ViewId) => void;
  counts: Partial<Record<ViewId, number>>;
  filter: LogFilter;
  theme: Theme;
}) {
  if (relayTabOf(view) !== "work") return null;
  return (
    <nav className="relaySubNav" aria-label="Work views">
      {WORK_SUB_VIEWS.map((item) => (
        <ViewTabLink
          key={item.view}
          view={item.view}
          label={item.label}
          className="viewTab relaySubTab"
          current={view === item.view}
          count={counts[item.view]}
          counted={item.counted}
          filter={filter}
          theme={theme}
          setView={setView}
        />
      ))}
    </nav>
  );
}
