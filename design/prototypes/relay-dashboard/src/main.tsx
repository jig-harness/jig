import Picker from "./Picker";
import { resetRepos } from "./RepoControls";
import { shownPriority, hasDiff } from "./shared";
import { resetPersonalAccounts } from "./PersonalAccounts";
import { Account } from "./Account";
import Commands from "./Commands";
import Queue, { queueItems } from "./Queue";
import { Profile, SignIn, type Provider } from "./Profile";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import {
  Layers,
  ListOrdered,
  GitMerge,
  Inbox as InboxIcon,
  Activity,
  Network,
  FlaskConical,
} from "lucide-react";
import { Logo } from "./Logo";
import { items, route, visible } from "./model";
import { ready, holds } from "./mergeData";
import { ID, type WorkItem, type Scope } from "./shared";
import Work, { resetFilters } from "./Work";
import Merge from "./Merge";
import Inbox, { useInbox, resetAnswers } from "./Inbox";
import Health from "./Health";

import { Demo, useDemo } from "./Demo";
import { labels } from "./flow";
import { head, MergeControl } from "./MergeControl";
function RecordEvidence({ page, row }: { page: string; row: WorkItem }) {
  const { board, scene } = useDemo();
  const entry = row.pr ? board[row.issue] : undefined;
  return (
    <>
      {" "}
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
        {entry?.moved
          ? "Revision " + head(row, entry) + " · diff pending fresh evidence"
          : hasDiff(row)
            ? "Revision " +
              (entry ? head(row, entry) : row.revision) +
              " · +" +
              row.plus +
              " −" +
              row.minus +
              " lines"
            : ""}
      </p>
    </>
  );
}
function RecordDetails({ page, row }: { page: string; row: WorkItem }) {
  const { board, scene } = useDemo();
  const entry = row.pr ? board[row.issue] : undefined;
  return (
    <>
      <div>
        {row.repo}
        <ID item={row} />
        <ID item={row} kind="pr" />
      </div>
      <p>
        {shownPriority(row.priority) && `${row.priority} priority · `}
        {row.host} · {entry ? labels[entry.phase] : row.state}
      </p>
      <RecordEvidence page={page} row={row} />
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
  );
}
function findRecord(page: string, selected?: number) {
  const row = selected
    ? items.find((r) => (page === "pr" ? r.pr : r.issue) === selected)
    : undefined;
  const pickup =
    page === "issue" ? holds.find((h) => h.issue === selected) : undefined;
  const dependency = items.find((r) => r.issue === pickup?.after);
  return {
    row,
    pickup,
    dependency,
    title: row?.title || pickup?.title || "Record unavailable",
  };
}
function RecordView({ page, selected }: { page: string; selected?: number }) {
  const { board } = useDemo();
  const { row, pickup, dependency, title } = findRecord(page, selected);
  return (
    <article className="app-record">
      <span className="eyebrow">
        Simulated {page === "pr" ? "forge" : "tracker"} record · No live
        connection
      </span>
      <h1>{title}</h1>
      {row && <RecordDetails page={page} row={row} />}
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
function App({ provider, end }: { provider: Provider; end: () => void }) {
  const [view, setView] = useState(() => route(location.hash));
  const [scope, setScope] = useState<Scope>("All");
  const [order, setOrder] = useState(ready.map((x) => x.issue));
  const { open, status } = useInbox(scope);
  const { board, scene } = useDemo();
  const count = visible(ready, scope).filter(
    (r) => board[r.issue].phase === "ready",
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
      if (next.selected && next.page === "queue")
        setScope((old) =>
          old !== "All" &&
          queueItems.find(([issue]) => issue === next.selected)?.[2] !== old
            ? "All"
            : old,
        );
      window.scrollTo(0, 0);
    }
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const props = { items, scope, setScope, selected, order, setOrder };
  const pages: Record<string, React.ReactNode> = {
    work: <Work {...props} status={status} open={open} />,
    merge: <Merge key={scene} {...props} />,
    inbox: <Inbox {...props} />,
    queue: <Queue scope={scope} view={view} />,
    health: <Health {...props} />,
    account: <Account provider={provider} />,
  };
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
                ["Queue", ListOrdered, 0],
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
            <Commands preview={setView} />
            {page !== "account" && (
              <div className="scope-control">
                <Picker
                  leading={<Network size={16} />}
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
                </Picker>
              </div>
            )}
            <Profile provider={provider} end={end} />
          </div>
        </div>
      </header>
      <main className="app-main">
        {pages[page] ?? <RecordView {...view} />}
      </main>
    </>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Session />);

function Session() {
  const [provider, set] = useState<Provider | null>(() => {
    if (new URLSearchParams(location.search).get("auth") === "managed")
      return "Managed";
    if (location.hash === "#signed-out") return null;
    try {
      if (sessionStorage.getItem("relay-demo-out")) return null;
    } catch {
      // A browser may deny storage for local files. The URL still reflects sign-out.
    }
    return "GitHub";
  });
  function change(next: Provider | null) {
    try {
      if (next) sessionStorage.removeItem("relay-demo-out");
      else sessionStorage.setItem("relay-demo-out", "1");
    } catch {
      // A browser may deny storage for local files. The URL still reflects sign-out.
    }
    resetFilters();
    resetRepos();
    resetPersonalAccounts();
    resetAnswers();
    try {
      history.replaceState(null, "", next ? "#work" : "#signed-out");
    } catch {
      location.hash = next ? "work" : "signed-out";
    }
    window.scrollTo(0, 0);
    set(next);
  }
  return provider ? (
    <Demo>
      <App provider={provider} end={() => change(null)} />
    </Demo>
  ) : (
    <SignIn start={change} />
  );
}
