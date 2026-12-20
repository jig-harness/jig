import { ThemeSelector } from "./theme";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import {
  Layers,
  GitMerge,
  Inbox as InboxIcon,
  Activity,
  ChevronDown,
  Network,
  FlaskConical,
} from "lucide-react";
import { Logo } from "./Logo";
import { items, route, visible } from "./model";
import { ready, holds } from "./mergeData";
import { ID, type Scope } from "./shared";
import { Demo, useDemo } from "./Demo";
import { canRequest, labels } from "./flow";
import { head, MergeControl } from "./MergeControl";
import Work from "./Work";
import Merge from "./Merge";
import Inbox, { useInbox } from "./Inbox";
import Health from "./Health";

function RecordView({ page, selected }: { page: string; selected?: number }) {
  const { board, scene } = useDemo();
  const row = items.find(
    (r) => selected && (page === "pr" ? r.pr : r.issue) === selected,
  );
  const entry = row?.pr && board[row.issue];
  const pickup =
    page === "issue" ? holds.find((h) => h.issue === selected) : undefined;
  const dependency = items.find((r) => r.issue === pickup?.after);
  return (
    <article className="app-record">
      <span className="eyebrow">
        Simulated {page === "pr" ? "forge" : "tracker"} record · No live
        connection
      </span>
      <h1>{row?.title || pickup?.title || "Record unavailable"}</h1>
      {row && (
        <>
          <div>
            {row.repo}
            <ID item={row} />
            <ID item={row} kind="pr" />
          </div>
          <p>
            {row.priority} priority · {row.host} ·{" "}
            {entry ? labels[entry.phase] : row.state}
          </p>
          {entry && page === "pr" && scene !== "empty" ? (
            <MergeControl key={row.issue} r={row} />
          ) : (
            <p>
              {entry && row.state === "Ready to merge"
                ? labels[entry.phase]
                : row.reason}
            </p>
          )}
          <p>
            {row.pr && row.revision !== "Unknown"
              ? "Revision " +
                (entry ? head(row, entry) : row.revision) +
                " · +" +
                row.plus +
                " −" +
                row.minus +
                " lines"
              : ""}
          </p>
          <div>
            <a href={`#work/${row.issue}`}>View in Work →</a>
            {entry && scene !== "empty" && (
              <a href={`#merge/${row.issue}`}>View in Merge →</a>
            )}
            {row.state === "Decision" && (
              <a href={`#inbox/${row.issue}`}>Read decision →</a>
            )}
          </div>
        </>
      )}
      {pickup && dependency && (
        <>
          <p>
            {pickup.repo} ·{" "}
            <a className="record-id" href={`#issue/${pickup.issue}`}>
              Issue #{pickup.issue}
            </a>
          </p>
          <p>
            {board[dependency.issue].phase === "merged"
              ? "Pickup no longer waits for"
              : "Pickup waits for"}{" "}
            <ID item={dependency} kind="pr" />. Other eligibility checks still
            apply.
          </p>
          <a href={`#merge/${dependency.issue}`}>Return to merge impact →</a>
        </>
      )}
      <a href="#work">All work</a>
    </article>
  );
}
function App() {
  const [view, setView] = useState(() => route(location.hash));
  const [scope, setScope] = useState<Scope>("All");
  const [order, setOrder] = useState(ready.map((x) => x.issue));
  const { open, status } = useInbox(scope);
  const { board, scene } = useDemo();
  const count = visible(ready, scope).filter((r) =>
    canRequest(board[r.issue].phase),
  ).length;
  const { page, selected } = view;
  useEffect(() => {
    function update() {
      const next = route(location.hash);
      setView(next);
      if (next.selected && ["work", "merge", "inbox"].includes(next.page))
        setScope((old) =>
          old !== "All" &&
          items.find((i) => i.issue === next.selected)?.host !== old
            ? "All"
            : old,
        );
      window.scrollTo(0, 0);
    }
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const props = { items, scope, setScope, selected, order, setOrder };
  return (
    <>
      <header className="app-bar">
        <div className="app-strip">
          <a href="#work" className="app-logo" aria-label="Jig home">
            <Logo />
          </a>
          <nav className="app-tabs" aria-label="Dashboard">
            {(
              [
                ["Work", Layers, 0],
                ["Merge", GitMerge, count],
                ["Inbox", InboxIcon, open],
                ["Health", Activity, 0],
              ] as const
            ).map(([label, Icon, n]) => (
              <a
                key={label}
                href={`#${label.toLowerCase()}`}
                aria-current={page === label.toLowerCase() ? "page" : undefined}
              >
                <Icon size={19} />
                {label}
                {n > 0 && <b>{n}</b>}
              </a>
            ))}
          </nav>
          <div className="app-controls">
            <span className="app-badge">
              <FlaskConical size={15} /> Sample data
            </span>
            <label className="app-menu">
              <Network size={16} />
              <select
                aria-label="Dispatch scope"
                value={scope}
                onChange={(e) => {
                  setScope(e.target.value as Scope);
                  if (selected)
                    location.hash = ["issue", "pr"].includes(page)
                      ? "work"
                      : page;
                }}
              >
                <option value="All">All dispatches</option>
                <option>Cedar</option>
                <option>Elm</option>
                <option value="Pine">Pine · stale</option>
              </select>
              <ChevronDown size={16} />
            </label>
            <ThemeSelector />
          </div>
        </div>
      </header>
      <main className="app-main">
        {page === "work" ? (
          <Work {...props} status={status} open={open} />
        ) : page === "merge" ? (
          <Merge key={scene} {...props} />
        ) : page === "inbox" ? (
          <Inbox {...props} />
        ) : page === "health" ? (
          <Health {...props} />
        ) : (
          <RecordView {...view} />
        )}
      </main>
    </>
  );
}
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <Demo>
      <App />
    </Demo>,
  );
