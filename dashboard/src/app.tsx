import { FollowupSummary } from "./followups.tsx";
import { StandingSource, useCurrentLine } from "./pr.tsx";
/**
 * The page's views, one per question: Merge, Needs you, Running, Queue and
 * History, each one column of full-width cards and each tab with its count,
 * beside Capacity and Help. The page opens on Merge while merge now holds a pull request,
 * else on Needs you, and while merge now holds one every other view flashes
 * it. Keys and the palette reach every card (`keys.ts`, `palette.tsx`).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LineSnapshot,
  RowsAnswer,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { receiptUrl } from "./api.ts";
import { PanelBoundary } from "./boundary.tsx";
import { CapacityView } from "./capacity.tsx";
import { ReadyBadge } from "./badge.ts";
import { tabCounts } from "./cards.ts";
import { ClipParts, CopyButton, KeyToast } from "./copy.tsx";
import { KeptTokenRecovery } from "./send-settings.tsx";
import { KeyBar } from "./key-bar.tsx";
import { FacetControls } from "./facet-controls.tsx";
import {
  EMPTY_CARD_FILTER,
  facetsFor,
  filterIsActive,
  type QueueGrouping,
} from "./facets.ts";
import { Fold, Hint, PopupRoot } from "./fold.tsx";
import { clock as clockLabel, hostDay } from "./format.ts";
import { HelpView } from "./help.tsx";
import {
  ALL_HOSTS,
  filterLineByHost,
  type HostScope,
  hostScopeOf,
  hostsOf,
  resolveHostScope,
} from "./host-filter.ts";
import { HubHealthPanel, hubBanners } from "./hub-health.tsx";
import { CONTROL_ICONS } from "./icons.ts";
import { Banner, COMMAND } from "./banner.tsx";
import { LinePanel } from "./line.tsx";
import { LogPanel } from "./log-panel.tsx";
import { type Forges, forgesOf } from "./links.ts";
import type { RowClock } from "./log-view.ts";
import { MergeFlash, MergePanel, useFlash } from "./merge.tsx";
import type { MergeCandidate, MergeRecheck } from "./merge-ranking.ts";
import { type FlashView, mergeNowCount, mergeReadiness } from "./merge-view.ts";
import { NeedsPanel } from "./needs.tsx";
import { answerBand, hasNeedRows, unreadText } from "./needs-view.ts";
import { Palette } from "./palette.tsx";
import {
  lastReadLead,
  type PageView,
  pageFresh,
  pageView,
  readLine,
} from "./page-view.ts";
import { QueuePanel } from "./queue.tsx";
import {
  type CapacityRead,
  type Read,
  type StateRead,
  useCapacityRead,
  useRowsRead,
  useStateRead,
} from "./reads.ts";
import { Refused } from "./refused.tsx";
import { relayWorkItems, type RelayWorkItem } from "./relay-model.ts";
import { RelayShell, viewHref, WorkSubNav } from "./relay-shell.tsx";
import { type Steering, useSteering, ViewFilter } from "./steering.tsx";
import { TicksPanel } from "./ticks.tsx";
import { bindAnswersToPark, forgetOldAnswers } from "./answers.ts";
import { storedListUntrusted, useKeptTokens } from "./forge-token.ts";
import { forgetOldSends } from "./sent.ts";
import { decisionRows } from "./picking.ts";
import {
  FILTERED_VIEWS,
  type LogFilter,
  openingView,
  replaceParam,
  tokenOf,
  useFilter,
  useQueueGrouping,
  useView,
  type ViewId,
} from "./search.ts";
import { schemeOf, type Theme, useTheme } from "./theme.ts";
import { clearDashboardServiceWorkerCache } from "./sw-register.ts";
import { staleBanners, timerBanner } from "./view.ts";
import { WindowPanel } from "./window-panel.tsx";
import { RelayHealthPanel } from "./relay-health.tsx";
import { RelayWorkPanel } from "./relay-work.tsx";

/** How often ages move between reads. */
const AGES_MOVE_MS = 20_000;

/** This device's running clock, moving often enough for ages shown in minutes, paused while hidden. */
function useMonoNow(): number {
  const [mono, setMono] = useState(() => performance.now());
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setMono(performance.now());
    };
    const timer = setInterval(tick, AGES_MOVE_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return mono;
}

export function App() {
  const [search] = useState(() => location.search);
  const token = useMemo(() => tokenOf(search), [search]);
  const { theme, setTheme } = useTheme();
  const scheme = schemeOf(theme);
  const [filter, setFilter] = useFilter();
  const [requestedHostScope, setHostScope] = useHostFilter();
  const [pollRows, setPollRows] = useState(false);
  useEffect(() => {
    const forget = () => {
      if (document.hidden) return;
      forgetOldAnswers(Date.now());
      forgetOldSends(Date.now());
    };
    forget();
    const timer = setInterval(forget, AGES_MOVE_MS);
    document.addEventListener("visibilitychange", forget);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", forget);
    };
  }, []);
  const state = useStateRead(token);
  const hosts = useMemo(
    () => hostsOf(state.data?.answer.line ?? null),
    [state.data?.answer.line],
  );
  const hostScope = resolveHostScope(requestedHostScope, hosts);
  const rows = useRowsRead(
    filter,
    token,
    state.data?.answer.timeZone ?? null,
    pollRows,
    hostScope,
  );
  const refused =
    state.failure?.kind === "refused" || rows.failure?.kind === "refused";
  useEffect(() => {
    if (refused) void clearDashboardServiceWorkerCache();
  }, [refused]);
  if (refused)
    return (
      <Refused
        scheme={scheme}
        Fold={Fold}
        copyCommand={<CopyButton text={COMMAND} idle="Copy command" />}
      >
        <div className="main">
          <KeptTokenRecovery />
        </div>
        <ClipParts />
      </Refused>
    );
  return (
    <Page
      token={token}
      theme={theme}
      setTheme={setTheme}
      history={{ filter, setFilter }}
      state={state}
      rows={rows}
      onHistoryTab={setPollRows}
      onHostScope={setHostScope}
    />
  );
}

/** How fresh the page is, in a few words that open the facts behind them. */
function Freshness({ view }: { view: PageView }) {
  const fresh = pageFresh(view);
  return (
    <Hint
      className={fresh.alarm ? "fresh late" : "fresh"}
      label={`How fresh this page is: ${fresh.short}`}
      trigger={
        <>
          <span className="dot" aria-hidden="true" />
          {fresh.short}
        </>
      }
    >
      {fresh.detail.map((sentence) => (
        <p key={sentence}>{sentence}</p>
      ))}
    </Hint>
  );
}

function useHostFilter(): [HostScope, (scope: HostScope) => void] {
  const [scope, setScope] = useState<HostScope>(() =>
    hostScopeOf(typeof location === "undefined" ? "" : location.search),
  );
  const choose = (next: HostScope) => {
    const normalized = next.trim() === "" ? ALL_HOSTS : next;
    setScope(normalized);
    try {
      replaceParam("host", normalized === ALL_HOSTS ? null : normalized);
    } catch (cause) {
      if (!(cause instanceof DOMException)) throw cause;
      // Restricted history keeps the host display filter in memory.
    }
  };
  return [scope, choose];
}

function SteeringPalette({ steer }: { steer: ReturnType<typeof useSteering> }) {
  if (steer.entries === null) return null;
  return (
    <Palette
      entries={steer.entries}
      onRun={steer.runPalette}
      onClose={steer.closePalette}
    />
  );
}

function useResolvedView(state: Read<StateRead>, rows: Read<RowsAnswer>) {
  const snapshot = pageView(state, rows, useMonoNow());
  const line = useCurrentLine(snapshot.line);
  // A pick made before the line kept park times counts for the first park time seen, in whichever view that line arrives.
  useEffect(() => {
    if (line === null) return;
    bindAnswersToPark(
      line.needs.map((n) => ({
        repo: n.repo,
        target: n.target,
        rows: decisionRows(n.decisions),
      })),
    );
  }, [line]);
  return { ...snapshot, line };
}

function usePageTab(
  read: boolean,
  line: PageView["line"],
  onHistoryTab: (active: boolean) => void,
) {
  // The opening view waits for the first answer: a failed first read must not settle it.
  const result = useView(read ? openingView(mergeNowCount(line)) : null);
  const [tab] = result;
  useEffect(() => {
    onHistoryTab(tab === "history");
  }, [tab, onHistoryTab]);
  return result;
}

function useScopedView(
  state: Read<StateRead>,
  rows: Read<RowsAnswer>,
  setHostScope: (scope: HostScope) => void,
) {
  const rawView = useResolvedView(state, rows);
  const hosts = useMemo(() => hostsOf(rawView.line), [rawView.line]);
  const hostScope = resolveHostScope(hostScopeOf(location.search), hosts);
  const filteredLine = useMemo(
    () => filterLineByHost(rawView.line, hostScope),
    [rawView.line, hostScope],
  );
  const view: PageView = useMemo(
    () => ({ ...rawView, line: filteredLine }),
    [rawView, filteredLine],
  );
  return { view, source: rawView.line, hosts, hostScope, setHostScope };
}

interface RelayViewState {
  items: RelayWorkItem[];
  order: MergeCandidate[];
  mergeLine: LineSnapshot | null;
  rechecks: MergeRecheck[];
  source: LineSnapshot | null;
  selected: string | null;
  invalidDetail: boolean;
  moved: boolean;
  moveFirst: (key: string) => void;
  resetOrder: () => void;
  decisions: number;
  fleetResourcesVisible: boolean;
  hostScope: HostScope;
  setHostScope: (scope: HostScope) => void;
}

function useRelayViews(view: PageView, source: LineSnapshot | null) {
  const { line, pastTense } = view;
  const [mergeMoves, setMergeMoves] = useState<string[]>([]);
  const merge = useMemo(
    () => mergeReadiness(line, mergeMoves, source, pastTense),
    [line, mergeMoves, source, pastTense],
  );
  const items = useMemo(
    () =>
      relayWorkItems(
        line,
        undefined,
        new Map(merge.rechecks.map(({ ready, reason }) => [ready, reason])),
      ),
    [line, merge.rechecks],
  );
  const relay: Omit<
    RelayViewState,
    | "selected"
    | "invalidDetail"
    | "fleetResourcesVisible"
    | "hostScope"
    | "setHostScope"
  > = {
    items,
    order: merge.order,
    mergeLine: merge.line,
    rechecks: merge.rechecks,
    source,
    moved: mergeMoves.length > 0,
    moveFirst: (key) =>
      setMergeMoves((previous) => [
        key,
        ...previous.filter((id) => id !== key),
      ]),
    resetOrder: () => setMergeMoves([]),
    decisions:
      line?.needs.reduce((count, need) => count + need.decisions.length, 0) ??
      0,
  };
  const [flash, dismissFlash] = useFlash(merge.line);
  return { relay, flash, dismissFlash };
}

function InvalidDetailNotice({ invalid }: { invalid: boolean }) {
  return invalid ? (
    <p className="relayWarn" role="status">
      This detail link is invalid.
    </p>
  ) : null;
}

function fleetResourcesVisibleOf(
  line: LineSnapshot | null,
  source: LineSnapshot | null,
): boolean {
  return (
    line?.health?.fleetResourcesVisible !== false &&
    source?.health?.fleetResourcesVisible !== false
  );
}

function capacityReadEnabled(
  tab: ViewId,
  fleetResourcesVisible: boolean,
): boolean {
  return tab === "capacity" && fleetResourcesVisible;
}

function HealthViews({
  line,
  clock,
  capacity,
  relay,
}: {
  line: LineSnapshot | null;
  clock: PageView["clock"];
  capacity: CapacityRead;
  relay: RelayViewState;
}) {
  const hasRelayHealth =
    line !== null &&
    (line.health !== undefined || (line.hosts?.length ?? 0) > 0);
  const capacityFailureCode =
    capacity.failure?.kind === "failed" ? capacity.failure.code : null;
  const effectiveFleetVisible =
    relay.fleetResourcesVisible && capacityFailureCode !== "viewer-refused";
  return (
    <>
      <PanelBoundary name="Factory health" className="relayHealth" reads={line}>
        <RelayHealthPanel
          line={line}
          sourceLine={relay.source}
          hostScope={relay.hostScope}
          setHostScope={relay.setHostScope}
          clock={clock}
          capacityFailureCode={capacityFailureCode}
        />
      </PanelBoundary>
      <HubHealthPanel
        line={line}
        clock={clock}
        fleetResourcesVisible={effectiveFleetVisible}
      />
      <CapacityView
        line={line}
        clock={clock}
        capacity={capacity}
        fleetResourcesVisible={effectiveFleetVisible}
        nestedUnderHealth={hasRelayHealth}
      />
    </>
  );
}

function Page({
  token,
  theme,
  setTheme,
  history,
  state,
  rows,
  onHistoryTab,
  onHostScope,
}: {
  token: string;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  history: {
    filter: LogFilter;
    setFilter: (patch: Partial<LogFilter>) => void;
  };
  state: Read<StateRead>;
  rows: Read<RowsAnswer>;
  onHistoryTab: (active: boolean) => void;
  onHostScope: (scope: HostScope) => void;
}) {
  const { filter, setFilter } = history;
  const [popupRoot, setPopupRoot] = useState<HTMLElement | null>(null);
  const { view, source, hosts, hostScope, setHostScope } = useScopedView(
    state,
    rows,
    onHostScope,
  );
  const { line, clock } = view;
  const { relay, flash, dismissFlash } = useRelayViews(view, source);
  const [tab, setTabNow, selected, invalidDetail] = usePageTab(
    view.answer !== null,
    relay.mergeLine,
    onHistoryTab,
  );
  const counts = tabCounts(
    relay.mergeLine,
    clock,
    rows.data?.total ?? null,
    relay.items.length,
  );
  const [grouping, setGrouping] = useQueueGrouping();
  const main = useRef<HTMLElement | null>(null);
  const steer = useSteering(main, {
    line: relay.mergeLine,
    clock,
    counts,
    setView: setTabNow,
    view: tab,
  });
  const fleetResourcesVisible = fleetResourcesVisibleOf(line, source);
  // The consumption panel reads the capacity report when Health/Capacity opens; its
  // subscription here is the same query, and it is what carries a refused
  // token to this page-wide boundary. It stays idle on every other tab and
  // when the viewer lacks owner/fleet visibility.
  const capacity = useCapacityRead(
    token,
    capacityReadEnabled(tab, fleetResourcesVisible),
  );
  if (capacity.failure?.kind === "refused")
    return (
      <Refused
        scheme={schemeOf(theme)}
        Fold={Fold}
        copyCommand={<CopyButton text={COMMAND} idle="Copy command" />}
      >
        <div className="main">
          <KeptTokenRecovery />
        </div>
        <ClipParts />
      </Refused>
    );
  return (
    <div
      className="dd"
      style={{ colorScheme: schemeOf(theme) }}
      ref={setPopupRoot}
    >
      <ReadyBadge ready={counts.merge} />
      <PopupRoot.Provider value={popupRoot}>
        <StandingSource.Provider value={{ line, clock }}>
          <RelayShell
            view={tab}
            setView={steer.go}
            counts={counts}
            filter={filter}
            theme={theme}
            setTheme={setTheme}
            hosts={hosts}
            hostScope={hostScope}
            setHostScope={setHostScope}
            fresh={<Freshness view={view} />}
            alarm={pageFresh(view).alarm}
          />
          <main className="main" ref={main}>
            <Banners view={view} />
            <InvalidDetailNotice invalid={invalidDetail} />
            <WorkSubNav
              view={tab}
              setView={steer.go}
              counts={counts}
              filter={filter}
              theme={theme}
            />
            <ViewTop
              tab={tab}
              flash={tab === "merge" ? null : flash}
              mergeHref={viewHref("merge", filter, theme)}
              onDismiss={dismissFlash}
              steer={steer}
              view={view}
              logHasRows={rows.data?.logHasRows === true}
              grouping={grouping}
              setGrouping={setGrouping}
            />
            <ViewBody
              tab={tab}
              view={view}
              log={rows.data}
              filter={filter}
              setFilter={setFilter}
              theme={theme}
              filterActive={filterIsActive(steer.cardFilter, facetsFor(tab))}
              filterKey={JSON.stringify(steer.cardFilter)}
              grouping={grouping}
              capacity={capacity}
              relay={{
                ...relay,
                selected,
                invalidDetail,
                fleetResourcesVisible,
                hostScope,
                setHostScope,
              }}
            />
          </main>
          <footer className="foot">
            <Colophon view={view} token={token} />
          </footer>
          <SteeringPalette steer={steer} />
          <KeyBar />
          <KeyToast />
          <ClipParts />
        </StandingSource.Provider>
      </PopupRoot.Provider>
    </div>
  );
}

/** What stands above a view: the merge flash, and the filter over its cards. */
function ViewTop({
  tab,
  flash,
  mergeHref,
  onDismiss,
  steer,
  view,
  logHasRows,
  grouping,
  setGrouping,
}: {
  tab: ViewId;
  flash: FlashView | null;
  mergeHref: string;
  onDismiss: () => void;
  steer: Steering;
  view: PageView;
  logHasRows: boolean;
  grouping: QueueGrouping;
  setGrouping: (grouping: QueueGrouping) => void;
}) {
  const { line, clock } = view;
  const needs =
    tab !== "needs"
      ? undefined
      : {
          fallback: answerBand(line, clock, logHasRows, view.pastTense),
          unread: line === null ? null : unreadText(line, clock.timeZone),
          at:
            view.pastTense && line !== null
              ? clockLabel(Date.parse(line.startedAt), clock.timeZone)
              : null,
          more: <FollowupSummary line={line} nowMs={clock.nowMs} />,
        };
  return (
    <>
      {flash === null ? null : (
        <MergeFlash
          flash={flash}
          href={mergeHref}
          onGo={() => steer.goAndFocus("merge")}
          onDismiss={() => {
            onDismiss();
            steer.focusStart();
          }}
        />
      )}
      {FILTERED_VIEWS.has(tab) && view.answer !== null ? (
        <>
          <ViewFilter
            value={steer.cardFilter.query}
            setValue={(query) =>
              steer.replaceCardFilter({ ...steer.cardFilter, query })
            }
          />
          <FacetControls
            view={tab}
            filter={steer.cardFilter}
            results={steer.filterResults}
            needs={needs}
            grouping={{ value: grouping, set: setGrouping }}
            replace={steer.replaceCardFilter}
            clear={() => {
              steer.replaceCardFilter(EMPTY_CARD_FILTER);
              steer.focusStart();
            }}
          />
        </>
      ) : null}
    </>
  );
}

/** The view the tab names. */
function ViewBody({
  tab,
  view,
  log,
  filter,
  setFilter,
  theme,
  filterActive,
  filterKey,
  grouping,
  capacity,
  relay,
}: {
  tab: ViewId;
  view: PageView;
  log: RowsAnswer | null;
  filter: LogFilter;
  setFilter: (patch: Partial<LogFilter>) => void;
  theme: Theme;
  filterActive: boolean;
  filterKey: string;
  grouping: QueueGrouping;
  capacity: CapacityRead;
  relay: RelayViewState;
}) {
  const { line, clock } = view;
  const today = hostDay(clock.nowMs, clock.timeZone);
  const rowClock: RowClock = useMemo(
    () => ({ today, timeZone: clock.timeZone }),
    [today, clock.timeZone],
  );
  const forges = useMemo(() => forgesOf(line), [line]);
  if (tab === "help") return <HelpView Fold={Fold} />;
  if (tab === "capacity")
    return (
      <HealthViews
        line={line}
        clock={clock}
        capacity={capacity}
        relay={relay}
      />
    );
  // The needs view mounts without an answer: the token settings it holds must stay reachable when the first state read fails.
  if (view.answer === null && tab !== "needs") return null;
  if (tab !== "history")
    return (
      <CardView
        tab={tab}
        view={view}
        filterActive={filterActive}
        filterKey={filterKey}
        grouping={grouping}
        relay={relay}
      />
    );
  return (
    <HistoryPanels
      theme={theme}
      view={view}
      log={log}
      filter={filter}
      setFilter={setFilter}
      rowClock={rowClock}
      forges={forges}
    />
  );
}

/** What stands above the answer: the server gone, the timer silent, a coded failure. */
function Banners({ view }: { view: PageView }) {
  const { line, coded } = view;
  const lead = lastReadLead(view);
  return (
    <>
      {view.gone ? (
        <Banner
          title="The server is not answering. This is what it last returned."
          body={`${lead}retrying every 60 s. It runs only while a person keeps it running: to start it again, run this on the host. Filters need the server and are off until it answers.`}
          command
          icon={CONTROL_ICONS.unreachable}
        />
      ) : view.overdue && line !== null ? (
        <Banner {...timerBanner(line, view.clock)} command={false} />
      ) : line === null ? null : (
        staleBanners(line, view.clock).map((b) => (
          <Banner
            key={b.key}
            title={b.title}
            body={b.body}
            command={false}
            {...(b.detail === undefined ? {} : { detail: b.detail })}
            {...(b.repositories === undefined
              ? {}
              : { repositories: b.repositories })}
          />
        ))
      )}
      {line === null
        ? null
        : hubBanners(line, view.clock).map((b) => (
            <Banner key={b.key} title={b.title} body={b.body} command={false} />
          ))}
      {coded === null ? null : (
        <Banner
          title={coded.reason}
          body={`${coded.code}. ${lead}retrying every 60 s.`}
          command={false}
        />
      )}
    </>
  );
}

/** One of the card views, its panel behind its own defect boundary. */
function CardView({
  tab,
  view,
  filterActive,
  filterKey,
  grouping,
  relay,
}: {
  tab: ViewId;
  view: PageView;
  filterActive: boolean;
  filterKey: string;
  grouping: QueueGrouping;
  relay: RelayViewState;
}) {
  const { line, clock } = view;
  const { tokens } = useKeptTokens();
  if (tab === "work")
    return (
      <PanelBoundary name="All work" className="relayWork" reads={line}>
        <RelayWorkPanel
          line={line}
          items={relay.items}
          clock={clock}
          mergeOrder={relay.order}
          readyCount={mergeNowCount(relay.mergeLine)}
          selected={relay.selected}
          invalidDetail={relay.invalidDetail}
          decisions={relay.decisions}
          stale={view.pastTense}
        />
      </PanelBoundary>
    );
  if (tab === "merge")
    return (
      <PanelBoundary name="Ready to merge" className="pMerge" reads={line}>
        <MergePanel line={line} clock={clock} {...relay} />
      </PanelBoundary>
    );
  if (tab === "running")
    return (
      <PanelBoundary name="What is running" className="pLine" reads={line}>
        <LinePanel
          line={line}
          clock={clock}
          local={view.local}
          fleetResourcesVisible={relay.fleetResourcesVisible}
        />
      </PanelBoundary>
    );
  if (tab === "queue")
    return (
      <PanelBoundary name="What is coming" className="pQueue" reads={line}>
        <QueuePanel
          line={line}
          clock={clock}
          grouping={grouping}
          filterActive={filterActive}
          filterKey={filterKey}
        />
      </PanelBoundary>
    );
  return (
    <>
      {(line !== null && hasNeedRows(line, clock.nowMs)) ||
      tokens.length > 0 ||
      storedListUntrusted() ? (
        <PanelBoundary name="What needs you" className="pNeeds" reads={line}>
          <NeedsPanel
            line={line}
            clock={clock}
            filterActive={filterActive}
            filterKey={filterKey}
            workItems={relay.items}
            selected={relay.selected}
          />
        </PanelBoundary>
      ) : null}
    </>
  );
}

/** History: how the recent ticks ran, the window over the outcome log and the log itself. */
function HistoryPanels({
  theme,
  view,
  log,
  filter,
  setFilter,
  rowClock,
  forges,
}: {
  theme: Theme;
  view: PageView;
  log: RowsAnswer | null;
  filter: LogFilter;
  setFilter: (patch: Partial<LogFilter>) => void;
  rowClock: RowClock;
  forges: Forges;
}) {
  const { gone, line, clock } = view;
  return (
    <>
      <PanelBoundary name="How the ticks ran" className="pTicks" reads={line}>
        <TicksPanel line={line} clock={clock} />
      </PanelBoundary>
      {log?.logHasRows === true ? (
        <PanelBoundary name="Window" className="pWindow" reads={log}>
          <WindowPanel
            answer={log}
            filter={filter}
            setFilter={setFilter}
            offline={gone}
            rowClock={rowClock}
          />
        </PanelBoundary>
      ) : null}
      <PanelBoundary name="How it went" reads={log}>
        <LogPanel
          theme={theme}
          answer={log}
          filter={filter}
          setFilter={setFilter}
          offline={gone}
          rowClock={rowClock}
          forges={forges}
        />
      </PanelBoundary>
    </>
  );
}

/** The footer's line: versions, the receipt, when the page read, and that it writes nothing to the host. */
function Colophon({ view, token }: { view: PageView; token: string }) {
  const { answer, version, line } = view;
  const hostSummary =
    line?.hosts !== undefined
      ? `${line.hosts.length} ${line.hosts.length === 1 ? "host" : "hosts"} via hub${line.hubHealth ? ` (${line.hubHealth.class})` : ""}`
      : "this host";
  const schemaName =
    line?.hosts === undefined ? "database schema" : "hub database schema";
  return (
    <div className="colophon m">
      <span>{hostSummary}</span>
      {version === null || answer === null ? null : (
        <>
          <span>{version}</span>
          <span>
            {schemaName} {answer.schema}
          </span>
          <CopyButton
            text={`${version}, ${schemaName} ${answer.schema}`}
            idle="Copy versions"
          />
        </>
      )}
      {line === null ? null : (
        <>
          <a href={receiptUrl(token, line.runId)}>receipt {line.runId}</a>
          <CopyButton text={line.runId} idle="Copy receipt id" />
        </>
      )}
      <span>{readLine(view)}</span>
      <span>
        read-only for the host: this page sends it GET requests and writes
        nothing there; your theme, the answers you pick or draft and any GitHub
        tokens you paste stay in this browser, and Send posts to GitHub directly
      </span>
    </div>
  );
}
