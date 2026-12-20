import Picker from "./Picker";
import RepoIcon from "./RepoIcon";
import Activity from "./Activity";
import { useEffect, useState } from "react";
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  GitMerge,
  Inbox,
  Search,
  Clock3,
} from "lucide-react";
import {
  type WorkItem,
  type PageProps,
  ID,
  shownPriority,
  hasDiff,
} from "./shared";
import { priorities, visible, time } from "./model";
import { useDemo } from "./Demo";
import { MergeControl } from "./MergeControl";
import { automatic, labels, canRequest, type Entry } from "./flow";
import { ready } from "./mergeData";
import { questionIssues } from "./Inbox";

function workLabel(row: WorkItem, entry: Entry, status: Props["status"]) {
  if (!row.pr)
    return status(row.issue) === "Acted" && row.state === "Decision"
      ? "Answered"
      : row.state;
  if (automatic(entry)) return "Auto-merge on";
  if (entry.phase === "waiting" && row.state !== "Ready to merge")
    return row.state;
  return labels[entry.phase];
}
function WorkState({ row, label }: { row: WorkItem; label: string }) {
  return (
    <span className="wk-state" data-state={label}>
      {label}
      {row.wait > 0 && <small>{time(row.wait)}</small>}
    </span>
  );
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const riskColor = (i: WorkItem) =>
  ["red", "amber", "blue", "mint"][priorities.indexOf(i.priority)];
function Spark({ row: r }: { row: WorkItem }) {
  if (!r.comments.length) return <>—</>;
  const unit = 99 / Math.max(14, r.comments.length);
  return (
    <svg
      className="wk-spark"
      viewBox="0 0 100 24"
      role="img"
      aria-label={`New comments per round ${r.comments.join(", ")}`}
    >
      {r.comments.map((v, i) => {
        const h = Math.max(1, (v * 22) / Math.max(1, ...r.comments));
        return (
          <rect
            key={i}
            x={i * unit}
            width={unit * 0.72}
            y={23 - h}
            height={h}
            rx=".7"
            fill="var(--mint)"
            opacity={v ? 0.78 : 0.3}
          />
        );
      })}
    </svg>
  );
}
function RoundPlot({ r }: { r: WorkItem }) {
  const n = r.comments.length;
  const [at, select] = useState(n - 1);
  const peak = Math.max(4, ...r.comments, ...r.threads.map((v) => v ?? 0)),
    w = 330 / n;
  const x = (i: number) => 60 + (i + 0.5) * w,
    y = (v: number) => 121 - (v * 93) / peak;
  const [failed, conflict] = [r.fails, r.conflicts].map((a) =>
    a.includes(at + 1),
  );
  const rev =
    at === n - 1
      ? r.revision
      : (Math.imul((at + 1) * 7919 + (r.pr ?? r.issue), 2654435761) >>> 0)
          .toString(16)
          .padStart(8, "0")
          .slice(-7);
  return (
    <div className="wk-plot">
      <div className="wk-flex">
        <h3>
          {n} {n === 1 ? "round" : "rounds"}
        </h3>
        <span>{sum(r.comments)} comments</span>
      </div>
      <div className="wk-key">
        <span>New comments</span>
        <span>Open threads</span>
      </div>
      <div style={{ position: "relative" }}>
        <svg
          viewBox="0 0 390 186"
          role="img"
          aria-label={`Review history for ${r.title}`}
        >
          <rect
            x={x(at) - Math.min(26, w / 2)}
            y={0}
            width={Math.min(52, w)}
            height={183}
            rx="4"
            fill="var(--mint)"
            opacity=".1"
          />
          {[0, peak / 2, peak].map((v) => (
            <g key={v}>
              <path d={`M60 ${y(v)}H390`} stroke="var(--line)" />
              <text x="44" y={y(v) + 4}>
                {v}
              </text>
            </g>
          ))}
          <text x="0" textAnchor="start" y="146">
            Build
          </text>
          <text x="0" textAnchor="start" y="172">
            Conflict
          </text>
          {r.comments.map((v, i) => (
            <g key={i}>
              {(n <= 10 ||
                at === i ||
                (Math.abs(i - at) > 1 && (i === 0 || (i + 1) % 5 === 0))) && (
                <text
                  x={x(i)}
                  y="16"
                  fill={i === at ? "var(--mint)" : undefined}
                >
                  {i + 1}
                </text>
              )}
              <rect
                x={x(i) - Math.min(16, w * 0.36)}
                y={y(v)}
                height={121 - y(v)}
                width={Math.min(32, w * 0.72)}
                fill="var(--mint)"
                opacity={i === at ? 1 : 0.6}
                rx="1.5"
              />
              <text
                x={x(i)}
                y="146"
                fill={r.fails.includes(i + 1) ? "var(--red)" : undefined}
              >
                {r.fails.includes(i + 1) ? "×" : "·"}
              </text>
              <text
                x={x(i)}
                y="172"
                fill={r.conflicts.includes(i + 1) ? "var(--amber)" : undefined}
              >
                {r.conflicts.includes(i + 1) ? "◆" : "·"}
              </text>
            </g>
          ))}
          {r.threads.map((v, i) => {
            const previous = r.threads[i - 1];
            return v === null ? (
              <text key={i} x={x(i)} y="66" fill="var(--amber)">
                ?
              </text>
            ) : (
              <g key={i}>
                {previous != null && (
                  <line
                    x1={x(i - 1)}
                    y1={y(previous)}
                    x2={x(i)}
                    y2={y(v)}
                    stroke="var(--amber)"
                    strokeWidth="1.8"
                  />
                )}
                <circle
                  cx={x(i)}
                  cy={y(v)}
                  r="3"
                  fill="var(--panel)"
                  stroke="var(--amber)"
                  strokeWidth="1.6"
                />
              </g>
            );
          })}
        </svg>
        <input
          aria-label="Review round"
          type="range"
          min={1}
          max={n}
          value={at + 1}
          onChange={(e) => select(Number(e.target.value) - 1)}
        />
      </div>
      <div className="wk-caption">
        × Failed &nbsp; ◆ Conflict &nbsp; ? Missing &nbsp; · Drag to inspect
      </div>
      <div className="wk-flex wk-step">
        <button
          type="button"
          aria-label="Previous round"
          disabled={at === 0}
          onClick={() => select(at - 1)}
        >
          <ChevronLeft size={17} />
        </button>
        <strong>
          Round {at + 1} of {n} · <code>{rev}</code>
        </strong>
        <button
          type="button"
          aria-label="Next round"
          disabled={at === n - 1}
          onClick={() => select(at + 1)}
        >
          <ChevronRight size={17} />
        </button>
      </div>
      <div aria-live="polite" className="wk-reading">
        <b>{r.comments[at]}</b> new comments · <b>{r.threads[at] ?? "?"}</b>{" "}
        open threads
        <br />
        <span style={{ color: failed ? "var(--red)" : "var(--mint)" }}>
          {failed ? "Build failed" : "Build passed"}
        </span>{" "}
        · {conflict ? "Merge conflict" : "No conflict"}
      </div>
    </div>
  );
}
const reports: Record<number, [string, string, string, number]> = {
  79: ["GPT-5.4", "atlas", "Build failed", 76],
  48: ["Sonnet 4.6", "harbor", "Repair update", 2],
  81: ["GPT-5.4", "spruce", "Review started", 6],
  46: ["Opus 4.6", "harbor", "Asked for input", 224],
  90: ["GPT-5.4", "atlas", "Review requested", 7],
  92: ["GPT-5.4", "river", "Host report", 32],
  65: ["Unassigned", "Unassigned", "Asked for input", 50],
  83: ["Opus 4.6", "summit", "Checks passed", 8],
  87: ["GPT-5.4", "spruce", "Review passed", 12],
  88: ["Sonnet 4.6", "harbor", "Checks passed", 14],
  42: ["GPT-5.4", "atlas", "Checks passed", 3],
  89: ["Opus 4.6", "summit", "Review passed", 24],
};
function WorkReport({ r }: { r: WorkItem }) {
  const [model, account, event, minutes] = reports[r.issue];
  return (
    <div className="wk-report">
      <span>
        Model <b>{model}</b>
      </span>
      <span>
        Account <b>{account}</b>
      </span>
      <span>
        Active <b>{time(r.duration[0])}</b>
      </span>
      <span>
        Last contact{" "}
        <b>
          {event} · {time(minutes)} ago
        </b>
      </span>
    </div>
  );
}
function WorkMerge({ r }: { r: WorkItem }) {
  const { scene } = useDemo();
  if (!r.pr || scene === "empty") return <p>{r.reason}</p>;
  return (
    <>
      {r.state !== "Ready to merge" && <p>{r.reason}</p>}
      <MergeControl r={r} />
    </>
  );
}
function WorkDetail({ r, place }: { r: WorkItem; place: number }) {
  return (
    <aside className="wk-detail">
      <a href="#work" className="wk-back">
        ← All work
      </a>
      <div className="wk-flex">
        <span className="eyebrow">
          <RepoIcon repo={r.repo} />
          {r.repo} · {r.host}
        </span>
        <div>
          <ID item={r} kind="pr" /> <ID item={r} />
        </div>
      </div>
      <h2>{r.title}</h2>
      <WorkReport r={r} />
      <WorkMerge r={r} />
      {place > 0 && (
        <a href={`#merge/${r.issue}`}>Preview merge order · Pick {place} →</a>
      )}
      {questionIssues.includes(r.issue) && (
        <a href={`#inbox/${r.issue}`}>View decision →</a>
      )}
      {r.comments.length > 0 && <RoundPlot r={r} />}
      {r.areas.length > 0 ? (
        <details>
          <summary>
            Change areas · {r.areas.length}{" "}
            {hasDiff(r) && (
              <code>
                +{r.plus} −{r.minus}
              </code>
            )}
          </summary>
          {r.areas.map((a) => (
            <div key={a} className="wk-flex">
              {a}
              <span
                style={{
                  color: r.high.includes(a) ? "var(--amber)" : undefined,
                }}
              >
                {r.high.includes(a) ? "High risk" : "No risk flag"}
              </span>
            </div>
          ))}
          <p>Area matches may overlap. Changed lines count once.</p>
        </details>
      ) : (
        hasDiff(r) && (
          <div className="wk-flex wk-lines">
            Changed lines{" "}
            <code>
              +{r.plus} −{r.minus}
            </code>
          </div>
        )
      )}
      <details>
        <summary>Time since pickup · {time(sum(r.duration))}</summary>
        {r.duration.map((v, i) => (
          <div className="wk-flex" key={i}>
            {["Active", "Stalled", "Waiting", "Unknown"][i]}
            <code>{time(v)}</code>
          </div>
        ))}
      </details>
    </aside>
  );
}
type Props = PageProps & {
  status: (issue: number) => string | undefined;
  open: number;
};
function WorkHeader({
  scope,
  open,
  nReady,
}: Pick<Props, "scope" | "open"> & { nReady: number }) {
  return (
    <div className="wk-head">
      <div>
        <h1>{scope === "All" ? "All work" : `${scope} work`}</h1>
        <p>
          {scope === "All" ? "Across your repositories" : `${scope} dispatch`} ·{" "}
          {scope === "All" || scope === "Pine" ? (
            <span style={{ color: "var(--amber)" }}>Pine stale 32m</span>
          ) : (
            "Current reports"
          )}{" "}
          · Sample agent data
        </p>
      </div>
      <div className="wk-quick">
        <a href="#merge">
          <GitMerge size={18} />
          <b>{nReady}</b> Ready to merge <ArrowRight size={15} />
        </a>
        <a href="#inbox">
          <Inbox size={18} />
          <b>{open}</b> Open decisions <ArrowRight size={15} />
        </a>
      </div>
    </div>
  );
}
function WorkDiff({ item: i }: { item: WorkItem }) {
  return (
    <div className="wk-diff">
      {hasDiff(i) && (
        <code>
          <span>+{i.plus}</span> −{i.minus}
        </code>
      )}
      {i.areas.length > 0 && (
        <small
          style={{
            color: i.high.length ? "var(--amber)" : undefined,
          }}
        >
          {i.areas[0]} {i.areas.length > 1 && `+${i.areas.length - 1}`}
        </small>
      )}
    </div>
  );
}
let saved = { repo: "", search: "", sort: "priority" };
export default function Work({
  items,
  scope,
  selected,
  order,
  open,
  status,
}: Props) {
  const [filters, set] = useState(() =>
    selected ? { ...saved, repo: "", search: "" } : saved,
  );
  const change = (v: Partial<typeof filters>) => {
    saved = { ...filters, ...v };
    set(saved);
    if (selected) location.hash = "work";
  };
  const rows = visible(
    items,
    scope,
    filters.search,
    filters.repo,
    filters.sort,
  );
  const hasPriority = rows.some((i) => shownPriority(i.priority));
  const hasAreas = rows.some((i) => i.areas.length);
  const { board } = useDemo();
  const scopedMergeOrder = order.filter((issue) => {
    const candidate = ready.find((item) => item.issue === issue);
    return (
      candidate &&
      canRequest(board[issue].phase) &&
      (scope === "All" || candidate.host === scope)
    );
  });
  const row = rows.find((i) => i.issue === selected) ?? rows[0];
  const nReady = scopedMergeOrder.length;
  useEffect(() => {
    if (selected && !rows.some((i) => i.issue === selected))
      set({ ...filters, repo: "", search: "" });
  }, [selected]);
  return (
    <div
      className={`wk ${hasPriority ? "" : "wk-unranked"} ${selected ? "wk-selected" : ""}`}
    >
      <WorkHeader scope={scope} open={open} nReady={nReady} />
      <div className="activity-wrap">
        <Activity scope={scope} />
      </div>
      <div className="wk-layout">
        <div className="wk-list">
          <div className="wk-filters">
            <label>
              <Search size={16} />
              <input
                aria-label="Search work"
                placeholder="Find a change or ID"
                value={filters.search}
                onChange={(e) => change({ search: e.target.value })}
              />
            </label>
            <Picker
              aria-label="Repository"
              value={filters.repo}
              onChange={(e) => change({ repo: e.target.value })}
            >
              <option value="">All repositories</option>
              <option>core</option>
              <option>studio</option>
            </Picker>
            <Picker
              aria-label="Sort order"
              value={filters.sort}
              onChange={(e) => change({ sort: e.target.value })}
            >
              <option value="priority">
                {hasPriority ? "Priority first" : "Default order"}
              </option>
              <option value="rounds">Most rounds</option>
              <option value="stall">Longest stall</option>
            </Picker>
          </div>
          <div className="wk-cols wk-label eyebrow">
            <span className="wk-p">{hasPriority && "Priority"}</span>
            <span>Change</span>
            <span>State</span>
            <span>{hasAreas ? "Diff · Area" : "Diff"}</span>
            <span>Rounds · New</span>
            <span>Elapsed</span>
          </div>
          {rows.map((i) => (
            <div
              key={i.issue}
              className={`wk-cols wk-row ${row === i ? "wk-active" : ""}`}
            >
              <span className="wk-p">
                {shownPriority(i.priority) && (
                  <span style={{ color: `var(--${riskColor(i)})` }}>
                    {["⇈", "▴", "◆", "▾"][priorities.indexOf(i.priority)]}{" "}
                    {i.priority}
                  </span>
                )}
              </span>
              <div className="wk-name">
                <a
                  data-command-row
                  aria-current={row === i}
                  href={`#work/${i.issue}`}
                >
                  {i.title}
                </a>
                <div>
                  <RepoIcon repo={i.repo} />
                  {i.repo} · <ID kind="pr" item={i} /> <ID item={i} />
                </div>
              </div>
              <WorkState row={i} label={workLabel(i, board[i.issue], status)} />
              <WorkDiff item={i} />
              <div className="wk-round">
                {i.comments.length > 0 && (
                  <>
                    {i.comments.length} <Spark row={i} />
                  </>
                )}
                {!!i.comments.length && (
                  <small>
                    {sum(i.comments)} total · {i.threads.at(-1) ?? "?"} open
                  </small>
                )}
              </div>
              <span className="wk-time">{time(sum(i.duration))}</span>
              <WorkReport r={i} />
            </div>
          ))}
          {!rows.length && (
            <p>
              No matching work.{" "}
              <button
                type="button"
                className="btn"
                onClick={() => change({ search: "", repo: "" })}
              >
                Reset filters
              </button>
            </p>
          )}
          <p className="wk-foot">
            <Clock3 size={14} />
            {rows.length} items · Sorting does not affect scheduling.
          </p>
        </div>
        {row && (
          <WorkDetail
            key={row.issue}
            r={row}
            place={scopedMergeOrder.indexOf(row.issue) + 1}
          />
        )}
      </div>
    </div>
  );
}
export function resetFilters() {
  saved = { repo: "", search: "", sort: "priority" };
}
