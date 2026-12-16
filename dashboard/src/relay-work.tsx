import { ArrowRight, Clock3, GitMerge, Inbox, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  LineSnapshot,
  WorkEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { askLineOf } from "./cards.ts";
import { lengthOf } from "./format.ts";
import { cardAttrs } from "./keys.ts";
import { type MergeCandidate, mergeKey, staleSource } from "./merge-ranking.ts";
import { Observation, Revision } from "./pr.tsx";
import { RelayDetailLink, WorkRecordLink } from "./relay-links.tsx";
import { observationMs, type RelayWorkItem } from "./relay-model.ts";
import { relaySelection } from "./search.ts";
import type { Clock } from "./view.ts";
import { EvidenceGaps, RoundSpark, WorkReview } from "./work-rounds.tsx";
import { WorkIntervals } from "./work-runs.tsx";
import {
  intervalDuration,
  isWorkSort,
  prioritizeMergeWork,
  roundCount,
  visibleWork,
  WORK_SORTS,
  type WorkSort,
  workRounds,
} from "./work-view.ts";

function RelayWorkIds({ item }: { item: RelayWorkItem }) {
  return (
    <span className="relayRecordIds">
      <WorkRecordLink
        repo={item.repo}
        kind="pr"
        identifier={item.prNumber}
        url={item.prUrl}
        forges={null}
      />
      <WorkRecordLink
        repo={item.repo}
        kind="issue"
        identifier={item.issueKey}
        url={item.issueUrl}
        forges={null}
      />
    </span>
  );
}

function DiffSize({ evidence }: { evidence: WorkEvidence | undefined }) {
  const { additions, deletions } = evidence ?? {};
  return additions == null && deletions == null ? null : (
    <code className="relayDiff">
      <span>+{additions ?? "?"}</span> −{deletions ?? "?"}
    </code>
  );
}

function WorkAreas({ evidence }: { evidence: WorkEvidence | undefined }) {
  const areas = evidence?.changeAreas;
  return (
    <details className="relayEvidenceFold">
      <summary>
        Change areas{areas === undefined ? "" : ` · ${areas.length}`}{" "}
        <DiffSize evidence={evidence} />
      </summary>
      {areas === undefined ? (
        <p>Change areas unavailable.</p>
      ) : areas.length === 0 ? (
        <p>No change areas matched.</p>
      ) : (
        <ul className="relayAreaList">
          {areas.map((area) => (
            <li key={area.area}>
              <b>{area.area}</b>
              <span className={area.highRisk ? "relayWarn" : "relayMuted"}>
                {[
                  area.highRisk ? "High risk" : null,
                  ...(area.flags ?? []),
                  area.serialized ? "Serialized" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function inboxTargetFor(
  line: LineSnapshot | null,
  item: RelayWorkItem,
): string | undefined {
  if (line === null || !item.decision) return undefined;
  const match = line.needs.find(
    (need) =>
      need.repo.toLowerCase() === item.repo.toLowerCase() &&
      need.target === item.target &&
      (item.host === null ||
        need.host === undefined ||
        need.host === item.host),
  );
  return (
    match?.decisions[0]?.inbox?.questionId ??
    match?.decisions[0]?.key ??
    item.target
  );
}

function WorkDetail({
  item,
  clock,
  stale,
  merge,
  inboxSelected,
  opened,
}: {
  item: RelayWorkItem;
  clock: Clock;
  stale: boolean;
  merge: { key: string; place: number } | null;
  inboxSelected: string | undefined;
  opened: boolean;
}) {
  const evidence = item.workEvidence;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (opened && matchMedia("(max-width: 899px)").matches)
      heading.current?.focus();
  }, [opened]);
  return (
    <aside className="relayDetail relayWorkDetail" aria-label="Work details">
      <RelayDetailLink view="work" className="relayBack">
        ← All work
      </RelayDetailLink>
      <div className="relayDetailMeta">
        <span>
          {item.repo}
          {item.hostName && ` · ${item.hostName}`}
        </span>
        <RelayWorkIds item={item} />
      </div>
      <h2 tabIndex={-1} ref={heading}>
        {item.title ?? item.target}
      </h2>
      <p className="relayState">{item.state}</p>
      <p>{item.reason}</p>
      <p>
        {item.prNumber !== null && (
          <>
            Head <Revision head={item.head ?? evidence?.head} /> ·{" "}
          </>
        )}
        <Observation at={evidence?.observedAt} clock={clock} />
        {stale && <strong className="relayWarn"> · Stale report</strong>}
      </p>
      <div className="relayDetailLinks">
        {merge && (
          <RelayDetailLink view="merge" selected={merge.key}>
            Merge order · Pick {merge.place}{" "}
            <ArrowRight size={16} aria-hidden="true" />
          </RelayDetailLink>
        )}
        {item.decision && (
          <RelayDetailLink
            view="inbox"
            {...(inboxSelected === undefined
              ? {}
              : { selected: inboxSelected })}
          >
            View decisions <ArrowRight size={16} aria-hidden="true" />
          </RelayDetailLink>
        )}
      </div>
      <WorkReview
        rounds={workRounds(item)}
        gaps={evidence?.gaps ?? []}
        clock={clock}
      />
      <WorkAreas evidence={evidence} />
      <WorkIntervals intervals={evidence?.intervals} clock={clock} />
      <EvidenceGaps
        gaps={evidence?.gaps.filter((gap) => gap.round == null) ?? []}
      />
    </aside>
  );
}

function WorkRow({
  item,
  clock,
  active,
}: {
  item: RelayWorkItem;
  clock: Clock;
  active: boolean;
}) {
  const wait = observationMs(item.waitingSince);
  const { role: _role, ...attrs } = cardAttrs({
    key: `work ${item.id}`,
    target: item.target,
    url: null,
    repo: item.repo,
    command: askLineOf(item.stage, item.repo, item.target),
    commandLabel: "jig ask line",
  });
  return (
    <li
      {...attrs}
      data-pr={item.prUrl ?? undefined}
      data-issue={item.issueUrl ?? undefined}
      className={`relayWorkRow${active ? " relaySelected" : ""}`}
    >
      <span className="relayPriority" data-priority={item.priority}>
        {item.priority}
      </span>
      <div className="relayWorkName">
        <RelayDetailLink
          view="work"
          selected={item.id}
          className="relayWorkTitle"
          aria-current={active ? "true" : undefined}
          data-card-toggle=""
        >
          {item.title ?? item.target}
        </RelayDetailLink>
        <div className="relayRowMeta">
          <span>
            {item.repo}
            {item.hostName && ` · ${item.hostName}`}
          </span>
          <RelayWorkIds item={item} />
        </div>
      </div>
      <span className="relayState">
        {item.state}
        {wait !== null && <small>{lengthOf(clock.nowMs - wait)}</small>}
      </span>
      <WorkDiffSummary evidence={item.workEvidence} />
      <WorkRoundSummary item={item} />
      <WorkTimeSummary item={item} clock={clock} />
    </li>
  );
}

function WorkDiffSummary({ evidence }: { evidence: WorkEvidence | undefined }) {
  const areas = evidence?.changeAreas ?? [];
  const area = areas.find((entry) => entry.highRisk) ?? areas[0];
  return (
    <div className="relayWorkDiff">
      <DiffSize evidence={evidence} />
      {area && (
        <small className={area.highRisk ? "relayWarn" : undefined}>
          {area.area}
          {areas.length > 1 && ` +${areas.length - 1}`}
        </small>
      )}
    </div>
  );
}

function WorkRoundSummary({ item }: { item: RelayWorkItem }) {
  const history = workRounds(item);
  const last = history.at(-1);
  const rounds = roundCount(item);
  return (
    <div className="relayWorkRounds">
      {rounds === null ? (
        <span className="relayMuted">—</span>
      ) : (
        <>
          <span>
            {rounds} <RoundSpark rounds={history} />
          </span>
          <small>{last?.unresolvedThreads ?? "?"} open</small>
        </>
      )}
    </div>
  );
}

function WorkTimeSummary({
  item,
  clock,
}: {
  item: RelayWorkItem;
  clock: Clock;
}) {
  const since = observationMs(item.since);
  const activeTimes = item.workEvidence?.intervals
    ?.filter((i) => i.kind === "active")
    .map((i) => intervalDuration(i, clock.nowMs));
  const activeTime =
    activeTimes?.length && activeTimes.every((ms) => ms !== null)
      ? lengthOf(activeTimes.reduce((sum, ms) => sum + ms, 0))
      : null;
  return (
    <span className="relayWorkElapsed">
      {since === null ? "—" : lengthOf(clock.nowMs - since)}
      {activeTime && <small>{activeTime} active</small>}
    </span>
  );
}

function WorkHeading({
  line,
  readyCount,
  decisions,
}: {
  line: LineSnapshot | null;
  readyCount: number;
  decisions: number;
}) {
  const staleHosts = line?.hosts?.filter((h) => h.health === "stale") ?? [];
  return (
    <header className="relayViewHead">
      <div>
        <h1 id="relay-work-heading" tabIndex={-1}>
          All work
        </h1>
        {staleHosts.length > 0 && (
          <p className="relayWarn">
            Partial coverage ·{" "}
            {staleHosts.map((h) => `${h.name} stale`).join(", ")}
          </p>
        )}
      </div>
      <div className="relayQuickLinks">
        <RelayDetailLink view="merge">
          <GitMerge size={18} aria-hidden="true" />
          <b>{readyCount}</b> Ready to merge{" "}
          <ArrowRight size={15} aria-hidden="true" />
        </RelayDetailLink>
        <RelayDetailLink view="inbox">
          <Inbox size={18} aria-hidden="true" />
          <b>{decisions}</b> Open decisions{" "}
          <ArrowRight size={15} aria-hidden="true" />
        </RelayDetailLink>
      </div>
    </header>
  );
}

function mergePosition(item: RelayWorkItem, order: readonly MergeCandidate[]) {
  if (item.prNumber === null) return null;
  const key = mergeKey(item.repo, item.prNumber);
  const index = order.findIndex((pick) => pick.key === key);
  return index < 0 ? null : { key, place: index + 1 };
}

export function RelayWorkPanel({
  line,
  items,
  clock,
  mergeOrder,
  readyCount,
  decisions,
  selected,
  invalidDetail,
  stale,
}: {
  line: LineSnapshot | null;
  items: RelayWorkItem[];
  clock: Clock;
  mergeOrder: readonly MergeCandidate[];
  readyCount: number;
  decisions: number;
  selected: string | null;
  invalidDetail: boolean;
  stale: boolean;
}) {
  const [query, setQuery] = useState("");
  const [repository, setRepository] = useState("");
  const [sort, setSort] = useState<WorkSort>("priority");
  const repos = [...new Set(items.map((item) => item.repo))].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  const repo = repos.includes(repository) ? repository : "";
  const rows = prioritizeMergeWork(
    visibleWork(items, { query, repo, sort }, clock.nowMs),
    mergeOrder.map((candidate) => candidate.key),
  );
  const { item, opened } = relaySelection(
    rows,
    selected,
    (row) => row.id,
    invalidDetail,
  );
  return (
    <section
      className={`relayWork${opened ? " relayDetailOpen" : ""}`}
      aria-labelledby="relay-work-heading"
    >
      <WorkHeading line={line} readyCount={readyCount} decisions={decisions} />
      <div className="relayDetailLayout">
        <div className="relayWorkList">
          <div className="relayWorkFilters">
            <label>
              <Search size={16} aria-hidden="true" />
              <input
                data-view-filter=""
                type="search"
                aria-label="Search work"
                placeholder="Find a change or ID"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setQuery("");
                }}
              />
            </label>
            <select
              aria-label="Repository"
              value={repo}
              onChange={(event) => setRepository(event.currentTarget.value)}
            >
              <option value="">All repositories</option>
              {repos.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
            <select
              aria-label="Sort order"
              value={sort}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (isWorkSort(next)) setSort(next);
              }}
            >
              {Object.entries(WORK_SORTS).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="relayWorkRow relayColumns" aria-hidden="true">
            <span>Priority</span>
            <span>Change</span>
            <span>State</span>
            <span>Diff · Area</span>
            <span>Rounds · New</span>
            <span>Elapsed</span>
          </div>
          <ol className="relayRows" aria-label="Work queue">
            {rows.map((r) => (
              <WorkRow key={r.id} item={r} clock={clock} active={r === item} />
            ))}
          </ol>
          {rows.length === 0 && (
            <p className="relayEmpty">
              {line === null
                ? "No dispatcher report yet."
                : "No matching work."}
            </p>
          )}
          <p className="relayListFoot">
            <Clock3 size={15} aria-hidden="true" />
            {rows.length} {rows.length === 1 ? "item" : "items"} · Display order
            only
          </p>
        </div>
        {item && (
          <WorkDetail
            key={item.id}
            item={item}
            clock={clock}
            stale={stale || staleSource(line, item.repo, item.host)}
            merge={mergePosition(item, mergeOrder)}
            inboxSelected={inboxTargetFor(line, item)}
            opened={opened}
          />
        )}
      </div>
    </section>
  );
}
