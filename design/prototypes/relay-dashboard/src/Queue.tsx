import Picker from "./Picker";
import RepoIcon from "./RepoIcon";
import { useLayoutEffect, useState } from "react";
import {
  ArrowUp,
  ArrowDown,
  GripVertical,
  Search,
  ArrowUpDown,
  GitBranch,
  RotateCcw,
} from "lucide-react";
import { shownPriority, type Scope } from "./shared";

export const queueItems = [
  [
    481,
    "core",
    "Unclaimed",
    "Urgent",
    3,
    0,
    "Prevent duplicate invitations when a team owner retries a timed-out request",
  ],
  [
    482,
    "studio",
    "Elm",
    "Unset",
    7,
    0,
    "Keep unsaved changes when switching between workspaces in the account settings panel",
  ],
  [
    483,
    "core",
    "Cedar",
    "High",
    14,
    57,
    "Resume contact imports from the last successful batch",
  ],
  [
    484,
    "studio",
    "Unclaimed",
    "Unknown",
    5,
    null,
    "Restore keyboard focus after closing the member picker",
  ],
  [
    485,
    "core",
    "Cedar",
    "Medium",
    26,
    0,
    "Include archived teams in the weekly activity export",
  ],
  [
    486,
    "studio",
    "Elm",
    "Unset",
    11,
    0,
    "Show a preview of custom date formats before saving",
  ],
  [
    487,
    "core",
    "Unclaimed",
    "Low",
    42,
    65,
    "Explain skipped rows in the contact import summary",
  ],
  [
    488,
    "studio",
    "Pine",
    "Unknown",
    55,
    null,
    "Remember collapsed groups in the workspace sidebar",
  ],
] as const;
type Row = (typeof queueItems)[number];

export function queueSelectionIsVisible(
  rows: readonly Row[],
  selected?: number,
) {
  return !selected || rows.some(([id]) => id === selected);
}

type QueueProps = { scope: Scope; view?: { selected?: number } };
export default function Queue(props: QueueProps) {
  return <QueueView key={props.scope} {...props} />;
}

function Dependency({ dep }: { dep: number | null }) {
  return (
    <span className="rq-dep" data-blocked={!!dep}>
      {dep ? (
        <>
          <GitBranch size={14} />
          Needs #{dep}
        </>
      ) : dep === null ? (
        "Deps unknown"
      ) : (
        "No dependencies"
      )}
    </span>
  );
}

function queueRows(
  scope: Scope,
  repo: string,
  query: string,
  facet: string,
  sort: string,
) {
  const base = queueItems.filter(
    ([id, r, h, , , , title]) =>
      (scope === "All" || h === scope) &&
      (!repo || r === repo) &&
      `#${id} ${title}`.toLowerCase().includes(query.toLowerCase().trim()),
  );
  const facets: Record<string, (r: Row) => boolean> = {
    All: () => true,
    ...(scope === "All" ? { Unclaimed: (r: Row) => r[2] === "Unclaimed" } : {}),
    Dependency: (r) => !!r[5],
  };
  const rank = { Urgent: 0, High: 1, Medium: 2, Low: 3, Unknown: 4, Unset: 4 };
  const filtered = base
    .filter(facets[facet])
    .sort((a, b) =>
      sort === "Priority"
        ? rank[a[3]] - rank[b[3]] || a[0] - b[0]
        : (a[4] - b[4]) * (sort === "Recently updated" ? 1 : -1),
    );
  return { base, facets, filtered };
}

function MoveButtons({
  id,
  index: i,
  count,
  move,
}: {
  id: number;
  index: number;
  count: number;
  move: (from: number, to: number) => void;
}) {
  return (
    <div className="rq-actions">
      {([-1, 1] as const).map((d) => (
        <button
          type="button"
          key={d}
          aria-label={`Move #${id}${d < 0 ? " up" : " down"}`}
          aria-disabled={i + d < 0 || i + d >= count}
          onClick={(e) => {
            e.stopPropagation();
            move(i, i + d);
          }}
        >
          {d < 0 ? <ArrowUp size={17} /> : <ArrowDown size={17} />}
        </button>
      ))}
    </div>
  );
}
function QueueView({ scope, view }: QueueProps) {
  const selected = view?.selected;
  const [query, search] = useState("");
  const [repo, filter] = useState("");
  const [sort, sortBy] = useState("Priority");
  const [facet, choose] = useState("All");
  const [preview, setPreview] = useState<Row[] | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [message, announce] = useState("");
  const { base, facets, filtered } = queueRows(scope, repo, query, facet, sort);
  const list = preview ?? filtered;
  // A palette choice can revisit the same address after filtering.
  // Only a new navigation should clear filters that hide its target.
  useLayoutEffect(() => {
    if (!selected) return;
    if (!queueSelectionIsVisible(list, selected)) {
      search("");
      filter("");
      choose("All");
      setPreview(null);
      clearDrag();
    }
    const frame = requestAnimationFrame(() => {
      const link = document.querySelector<HTMLAnchorElement>(
        ".rq-issue a[aria-current]",
      );
      link?.focus({ preventScroll: true });
      link?.closest("article")?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [view]);
  function move(from: number, to: number) {
    if (!preview || to < 0 || to >= list.length || from === to) return;
    const next = preview.slice();
    const [item] = next.splice(from, 1);
    if (!item) return;
    next.splice(to, 0, item);
    setPreview(next);
    announce(
      "Issue " +
        item[0] +
        " moved to position " +
        (to + 1) +
        " of " +
        list.length,
    );
  }
  function clearDrag() {
    setDrag(null);
    setOver(null);
  }
  return (
    <section className="rq">
      <header>
        <div>
          <h1>Queue</h1>
          <p>Queued in the tracker. Dispatch checks eligibility at pickup.</p>
        </div>
        <button
          type="button"
          className="btn"
          disabled={list.length < 2 && !preview}
          onClick={() => {
            setPreview(preview ? null : filtered);
            announce("");
            clearDrag();
          }}
        >
          <ArrowUpDown size={16} />
          {preview ? "Exit preview" : "Preview order"}
        </button>
      </header>
      {preview ? (
        <div className="rq-notice">
          <div>
            <strong>Local preview</strong>
            <p>
              Drag a handle or use the arrows. Pickup order stays unchanged.
              Exiting discards your changes.
            </p>
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setPreview(filtered);
              announce("Preview reset");
            }}
          >
            <RotateCcw size={15} />
            Reset
          </button>
        </div>
      ) : (
        <div className="rq-tools">
          <div className="rq-facets">
            {Object.entries(facets).map(([name, test]) => (
              <button
                type="button"
                key={name}
                aria-pressed={name === facet}
                onClick={() => choose(name)}
              >
                {name} <b>{base.filter(test).length}</b>
              </button>
            ))}
          </div>
          <label>
            <Search size={16} />
            <input
              aria-label="Search queue"
              value={query}
              type="search"
              maxLength={128}
              placeholder="Title or issue number"
              onChange={(e) => search(e.target.value)}
            />
          </label>
          <Picker
            aria-label="Repository"
            value={repo}
            onChange={(e) => filter(e.target.value)}
          >
            <option value="">All repos</option>
            <option>core</option>
            <option>studio</option>
          </Picker>
          <Picker
            aria-label="Sort queue by"
            value={sort}
            onChange={(e) => sortBy(e.target.value)}
          >
            <option>Priority</option>
            <option>Recently updated</option>
            <option>Oldest update</option>
          </Picker>
        </div>
      )}
      <span className="rq-sr" role="status">
        {message}
      </span>
      <div className="rq-grid" data-preview={!!preview}>
        <div className="rq-line eyebrow">
          {preview && <span>Pos.</span>}
          <span>Issue</span>
          <span>Dependencies</span>
          <span>Dispatch</span>
          <span>Updated</span>
          {preview && <span>Move</span>}
        </div>
        {list.map(([id, r, h, priority, age, dep, title], i) => (
          <article
            key={id}
            className="rq-line"
            data-over={i === over}
            onDragStart={(e) => {
              setDrag(i);
              e.dataTransfer.setData("text/plain", String(id));
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={clearDrag}
            onDragOver={(e) => {
              if (drag !== null) {
                e.preventDefault();
                setOver(i);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag !== null) move(drag, i);
              clearDrag();
            }}
          >
            {preview && (
              <span className="rq-grip" draggable>
                <GripVertical size={18} />
                {i + 1}
              </span>
            )}
            <div className="rq-issue">
              <a
                data-command-row
                aria-current={id === selected ? "page" : undefined}
                href={`#queue/${id}`}
              >
                <code>
                  <RepoIcon repo={r} />
                  {r} #{id}
                </code>
                {shownPriority(priority) && (
                  <span className="rq-priority" data-level={priority}>
                    {shownPriority(priority)}
                  </span>
                )}
                <h3>{title}</h3>
              </a>
            </div>
            <Dependency dep={dep} />
            <span>
              {h}
              {h === "Pine" && <b className="rq-stale"> · stale</b>}
            </span>
            <span className="rq-age">{age}m ago</span>
            {preview && (
              <MoveButtons id={id} index={i} count={list.length} move={move} />
            )}
          </article>
        ))}
      </div>
      {!list.length && (
        <div className="rq-empty">
          <h3>No matching issues</h3>
          <button
            type="button"
            className="btn"
            onClick={() => {
              choose("All");
              filter("");
              search("");
            }}
          >
            Clear filters
          </button>
        </div>
      )}
    </section>
  );
}
