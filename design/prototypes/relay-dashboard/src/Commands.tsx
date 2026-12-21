import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { items, route } from "./model";
import { queueItems } from "./Queue";
import { destinations, shortcut } from "./shortcuts";

const pages = Object.entries(destinations).map(([key, title]) => ({
  title,
  hash: "#" + title.toLowerCase(),
  hint: "g " + key,
  context: "Go to",
}));
const commands = [
  ...pages,
  ...items.map(({ issue, title, repo, pr }) => ({
    title,
    hash: "#work/" + issue,
    context: repo + " · Issue #" + issue + (pr ? " · PR #" + pr : ""),
    hint: "",
  })),
  ...queueItems.map(([issue, repo, , , , , title]) => ({
    title,
    hash: "#queue/" + issue,
    context: repo + " · Issue #" + issue + " · Queue",
    hint: "",
  })),
];

function visibleTarget(el: HTMLElement) {
  return el.getClientRects().length > 0;
}

function rowContainer(target: HTMLElement) {
  return target.closest<HTMLElement>(".wk-row, .mg-item, .rq-line") ?? target;
}

type Direction = "next" | "previous";
type Preview = (target: ReturnType<typeof route>) => void;

export function keyboardTarget(
  direction: Direction,
  count: number,
  focused: number,
  current: number,
  split: boolean,
) {
  const from = focused < 0 && split ? current : focused;
  const index =
    direction === "next"
      ? Math.min(count - 1, from + 1)
      : from < 0
        ? count - 1
        : Math.max(0, from - 1);
  return { index, preview: split };
}

function moveRow(action: Direction, preview: Preview) {
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("[data-command-row]"),
  ).filter(visibleTarget);
  if (!rows.length) return;
  const focused = rows.findIndex((row) =>
    rowContainer(row).contains(document.activeElement),
  );
  const current = rows.findIndex(
    (row) => row.getAttribute("aria-current") === "true",
  );
  const detail = document.querySelector<HTMLElement>(
    ".wk-detail, .mg-side, .ib-side",
  );
  const target = keyboardTarget(
    action,
    rows.length,
    focused,
    current,
    !!detail && visibleTarget(detail),
  );
  const row = rows[target.index];
  row.focus({ preventScroll: true });
  rowContainer(row).scrollIntoView({ block: "nearest" });
  if (
    target.preview &&
    row instanceof HTMLAnchorElement &&
    target.index !== current
  ) {
    // Preview the selected record without activating a link or resetting page scroll.
    try {
      const query = location.hash.split("?")[1];
      history.replaceState(
        history.state,
        "",
        row.hash + (query ? "?" + query : ""),
      );
    } catch {
      // Local-file previews can reject History updates; selection still works.
    }
    preview(route(row.hash));
    detail?.scrollTo(0, 0);
  }
}
function search(show: () => void) {
  const field = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'main input[aria-label^="Search"]',
    ),
  ).find(visibleTarget);
  if (field) {
    field.focus();
    field.select();
  } else show();
}
function handleEscape(event: KeyboardEvent) {
  if (event.target instanceof HTMLInputElement) {
    event.preventDefault();
    event.target.blur();
    return;
  }
  const [page, id] = location.hash.split("/");
  if (!id) return;
  location.hash = page === "#pr" || page === "#issue" ? "work" : page;

  event.preventDefault();
}

export default function Commands({ preview }: { preview: Preview }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [go, setGo] = useState(false);
  const [letters, setLetters] = useState(true);
  const results = commands.filter((c) =>
    (c.context + " " + c.title)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  function show() {
    setIndex(0);
    setQuery("");
    dialog.current?.showModal();
    input.current?.focus();
  }
  function choose(hash: string) {
    dialog.current?.close();
    if (location.hash === hash)
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    else location.hash = hash;
  }

  useEffect(() => {
    let pending = false;
    let timer: number | undefined;
    function clear() {
      window.clearTimeout(timer);
      pending = false;
      setGo(false);
    }
    function handle(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      const action = shortcut(event, pending);
      const cancelling = pending;
      clear();
      if (!action) return;
      if (action === "open") {
        (document.activeElement as HTMLElement | null)?.click();
        return;
      }
      if (action === "escape") {
        if (!cancelling) handleEscape(event);
        return;
      }
      if (!letters && action !== "palette") return;
      execute(action);
      event.preventDefault();
    }
    function execute(
      action: Exclude<ReturnType<typeof shortcut>, null | "open" | "escape">,
    ) {
      if (action === "next" || action === "previous") moveRow(action, preview);
      else if (action === "goto") {
        pending = true;
        setGo(true);
        timer = window.setTimeout(clear, 2000);
      } else if (action === "search") search(show);
      else if (action === "palette" || action === "help") show();
      else location.hash = action;
    }
    window.addEventListener("keydown", handle);
    window.addEventListener("blur", clear);
    window.addEventListener("pointerdown", clear);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", handle);
      window.removeEventListener("blur", clear);
      window.removeEventListener("pointerdown", clear);
    };
  }, [letters, preview]);

  useEffect(() => {
    dialog.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [index, query]);
  return (
    <>
      <button
        type="button"
        className="cmd-trigger"
        aria-label="Command palette"
        aria-haspopup="dialog"
        title="Command palette (Ctrl or ⌘ K)"
        onClick={show}
      >
        <Search size={18} />
        <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd>
      </button>
      {go && (
        <div className="cmd-go" role="status">
          Go to{" "}
          {pages.map((p) => (
            <span key={p.hash}>
              <kbd>{p.hint.slice(-1)}</kbd> {p.title}
            </span>
          ))}
        </div>
      )}
      <dialog
        ref={dialog}
        aria-label="Command palette"
        className="cmd-panel"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
      >
        <div className="cmd-input">
          <Search size={20} />
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-list"
            aria-activedescendant={results[index] ? "cmd-" + index : undefined}
            aria-label="Search pages and work"
            placeholder="Find a page or work item"
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && results[index]) {
                e.preventDefault();
                choose(results[index].hash);
              }
              if (
                (e.key === "ArrowDown" || e.key === "ArrowUp") &&
                results.length
              ) {
                e.preventDefault();
                setIndex(
                  (i) =>
                    (i + (e.key === "ArrowDown" ? 1 : -1) + results.length) %
                    results.length,
                );
              }
            }}
          />
          <button
            type="button"
            aria-label="Close command palette"
            onClick={() => dialog.current?.close()}
          >
            <X size={18} />
          </button>
        </div>
        <div role="listbox" aria-label="Commands" id="cmd-list">
          {results.map((c, i) => (
            <button
              type="button"
              tabIndex={-1}
              key={c.hash}
              role="option"
              id={"cmd-" + i}
              aria-selected={i === index}
              onClick={() => choose(c.hash)}
            >
              <span>
                {c.hint ? (
                  c.title
                ) : (
                  <>
                    <small>{c.context}</small>
                    {c.title}
                  </>
                )}
              </span>
              {c.hint && letters ? (
                <kbd>{c.hint}</kbd>
              ) : (
                <ArrowUpRight size={16} />
              )}
            </button>
          ))}
        </div>
        {!results.length && (
          <p role="status">No results. Try a title or issue number.</p>
        )}
        <footer>
          <span>↑ ↓ Navigate · Enter Open · Esc Close</span>
          <label>
            <input
              type="checkbox"
              checked={letters}
              onChange={(e) => setLetters(e.target.checked)}
            />{" "}
            Letter shortcuts
          </label>
          {letters && (
            <span>
              j / k Move through rows · g Go to · / Search · ? Shortcuts
            </span>
          )}
        </footer>
      </dialog>
    </>
  );
}
