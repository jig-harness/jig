import { useState, useRef } from "react";
import {
  Pause,
  Play,
  X,
  ListMinus,
  Undo2,
  Ellipsis,
  ChevronRight,
} from "lucide-react";
import RepoIcon from "./RepoIcon";
export type Preferences = { hidden: string[]; paused: string[] };
type Action = "pause" | "resume" | "remove" | "restore";
export function withAction(
  previous: Preferences,
  key: string,
  action: Action,
): Preferences {
  const field =
    action === "remove" || action === "restore" ? "hidden" : "paused";
  const next = new Set(previous[field]);
  if (action === "remove" || action === "pause") next.add(key);
  else next.delete(key);
  return { ...previous, [field]: [...next] };
}
const sample: Preferences = {
  hidden: [],
  paused: ["fieldworks/studio", "northlake/analytics"],
};
let snapshot = sample;
export function resetRepos() {
  snapshot = sample;
}
type Change = { previous: Preferences; message: string };
const descriptions = {
  remove: "Removed from my list",
  restore: "Restored to my list",
  pause: "New pickups paused",
  resume: "New pickups resumed",
};

export function useRepositories() {
  const [prefs, setPrefs] = useState(snapshot);
  const [last, remember] = useState<Change | null>(null);
  const [target, select] = useState("");
  const [confirm, ask] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const [owner, repo] = target.split("/");
  const paused = prefs.paused.includes(target);
  const hidden = prefs.hidden.includes(target);
  function open(key: string) {
    select(key);
    ask(false);
    ref.current?.showModal();
  }
  function close() {
    ref.current?.close();
  }
  function apply(action: Action) {
    close();
    remember({
      previous: prefs,
      message: `${descriptions[action]} · ${target}`,
    });
    snapshot = withAction(prefs, target, action);
    setPrefs(snapshot);
  }
  function undo() {
    if (!last) return;
    snapshot = last.previous;
    setPrefs(snapshot);
    remember(null);
  }
  const dialog = (
    <>
      <dialog
        ref={ref}
        className="repo-actions"
        aria-labelledby="repo-title"
        closedby="any"
      >
        <div>
          <div className="repo-head">
            <span>Repository · Local preview</span>
            <button
              type="button"
              aria-label="Close repository controls"
              onClick={close}
            >
              <X size={18} />
            </button>
          </div>
          <h2 id="repo-title">
            <RepoIcon owner={owner} repo={repo} fallback />
            {target}
          </h2>
          {confirm ? (
            <>
              <h3>Remove from my list?</h3>
              <p>
                This hides the repository from your list. Your access, pickup
                settings and work in progress stay unchanged. You can restore it
                from Removed.
              </p>
              <div className="repo-foot">
                <button type="button" onClick={close}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="repo-remove"
                  onClick={() => apply("remove")}
                >
                  Remove from my list
                </button>
              </div>
            </>
          ) : (
            <Actions
              paused={paused}
              hidden={hidden}
              apply={apply}
              remove={() => ask(true)}
            />
          )}
        </div>
      </dialog>
      {last && (
        <div className="repo-undo">
          <span role="status">{last.message}</span>
          <button type="button" onClick={undo}>
            Undo
          </button>
          <button
            type="button"
            aria-label="Dismiss update"
            onClick={() => remember(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </>
  );
  function row(owner: string, repo: string) {
    const key = `${owner}/${repo}`;
    const paused = prefs.paused.includes(key);
    return (
      <li key={key}>
        <button
          type="button"
          className="repo-item"
          data-command-row
          aria-label={`Manage ${key} · Pickups ${paused ? "paused" : "enabled"}`}
          aria-haspopup="dialog"
          onClick={() => open(key)}
        >
          <RepoIcon owner={owner} repo={repo} fallback />
          <span>{repo}</span>
          {paused && <small className="is-paused">Pickups paused</small>}
          <Ellipsis size={18} />
        </button>
      </li>
    );
  }
  return { dialog, row, prefs };
}
function Actions({
  paused,
  hidden,
  apply,
  remove,
}: {
  paused: boolean;
  hidden: boolean;
  apply: (action: Action) => void;
  remove: () => void;
}) {
  return (
    <>
      <h3>
        New pickups{" "}
        <span className={paused ? "is-paused" : ""}>
          {paused ? "Paused" : "Enabled"}
        </span>
      </h3>
      <p>
        Only affects your new pickups here. Work in progress and other people’s
        pickups continue.
      </p>
      <button
        type="button"
        className="repo-pause"
        onClick={() => apply(paused ? "resume" : "pause")}
      >
        {paused ? <Play size={16} /> : <Pause size={16} />}
        {paused ? "Resume" : "Pause"} new pickups
      </button>
      <button
        type="button"
        className="repo-other"
        onClick={() => (hidden ? apply("restore") : remove())}
      >
        {hidden ? <Undo2 size={17} /> : <ListMinus size={17} />}
        {hidden ? "Restore to my list" : "Remove from my list"}
        <ChevronRight size={16} />
      </button>
    </>
  );
}
