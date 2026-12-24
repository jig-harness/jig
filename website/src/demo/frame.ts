// Runs in a frame before the dashboard's own script and stands between it and
// the browser. Calls go to the demo's hub in the page around the frame, and
// nothing goes to a network. The dashboard itself is unchanged.
import { relayRoute } from "../../../packages/app/src/routes.ts";
import type { DemoHub } from "./hub.ts";

/** What the page around the frame offers it. */
export interface DemoHost {
  readonly hub: DemoHub;
}
declare global {
  interface Window {
    jigDemo?: DemoHost;
  }
}

/** How long after a press nothing new comes by itself. */
const ACTIVE_MS = 8_000;
const OUTSIDE = "This is sample data, so there is no page behind this link.";

const demo = window === window.parent ? undefined : window.parent.jigDemo;

function memoryStorage(seed: Readonly<Record<string, string>>): Storage {
  const kept = new Map(Object.entries(seed));
  return {
    get length() {
      return kept.size;
    },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (index) => [...kept.keys()][index] ?? null,
    removeItem: (key) => void kept.delete(key),
    setItem: (key, value) => void kept.set(key, value),
  };
}

const replace = (target: object, name: string, value: unknown) =>
  Object.defineProperty(target, name, { configurable: true, value });

const siteTheme = () =>
  window.parent.document.documentElement.dataset.theme === "light"
    ? "light"
    : "dark";

/** What a dashboard could keep, ask for or register outlives the visit, or
 * would mix with what the site keeps under the same names. */
function withoutTheBrowser() {
  replace(
    window,
    "localStorage",
    memoryStorage({ "jig-work-scope": "everyone", "jig-theme": siteTheme() }),
  );
  replace(window, "sessionStorage", memoryStorage({}));
  for (const name of ["indexedDB", "caches", "BroadcastChannel"])
    replace(window, name, undefined);
  for (const name of ["PushManager", "Notification"])
    Reflect.deleteProperty(window, name);
  for (const name of ["serviceWorker", "setAppBadge", "clearAppBadge"])
    Reflect.deleteProperty(Navigator.prototype, name);
}

function answerCalls({ hub }: DemoHost) {
  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { body, signal } = init ?? {};
    // Only calls to a hub have a message. Everything else is left unanswered,
    // such as the question whether this hub offers a sign-in with GitHub.
    if (
      typeof body !== "string" ||
      new URL(String(input), location.href).origin !== location.origin
    )
      return new Response(null, { status: 404 });
    signal?.throwIfAborted();
    const answer = await hub.handle(body, signal ?? undefined);
    signal?.throwIfAborted();
    return new Response(answer.body, {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  replace(window, "fetch", send);
}

/** The page's own switch sets the theme of the frame too. */
function followTheme() {
  const follow = () => {
    const select = document.querySelector<HTMLSelectElement>(
      ".theme-control select",
    );
    if (!select || select.value === siteTheme()) return;
    select.value = siteTheme();
    select.dispatchEvent(new Event("change"));
  };
  new MutationObserver(follow).observe(window.parent.document.documentElement, {
    attributeFilter: ["data-theme"],
  });
}

const note = document.createElement("p");
let noteTimer: ReturnType<typeof setTimeout> | undefined;
function say(text: string) {
  note.className = "demo-note";
  note.setAttribute("role", "status");
  if (!note.isConnected) document.body.append(note);
  note.textContent = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    note.textContent = "";
  }, 6_000);
}

/** Beside the page's text the frame adds no steps to the visitor's history,
 * and nothing in it leads away. */
function stayHere(embedded: boolean) {
  addEventListener("click", (event) => {
    const target = event.target;
    const link =
      target instanceof Element
        ? target.closest<HTMLAnchorElement>("a[href]")
        : null;
    if (!link || event.defaultPrevented) return;
    const { href } = link;
    const here = href.split("#")[0] === location.href.split("#")[0];
    if (!here) {
      event.preventDefault();
      say(OUTSIDE);
    } else if (embedded) {
      event.preventDefault();
      if (href !== location.href) location.replace(href);
      else dispatchEvent(new HashChangeEvent("hashchange"));
    }
  });
  if (embedded) history.pushState = history.replaceState.bind(history);
}

const TYPING =
  "textarea, select, input:not([type=radio], [type=checkbox], [type=button])";

function tellTheHub({ hub }: DemoHost) {
  let activeAt = Number.NEGATIVE_INFINITY;
  for (const name of ["pointerdown", "keydown", "wheel", "touchmove"])
    addEventListener(
      name,
      () => {
        activeAt = performance.now();
      },
      { capture: true, passive: true },
    );
  const leave = hub.watch({
    busy: () =>
      document.querySelector("dialog[open], :popover-open") !== null ||
      (document.hasFocus() && !!document.activeElement?.matches(TYPING)),
    active: () => performance.now() - activeAt < ACTIVE_MS,
    reading: () => relayRoute(location.hash).workId,
  });
  addEventListener("pagehide", leave);
}

if (demo) {
  withoutTheBrowser();
  answerCalls(demo);
  followTheme();
  stayHere(
    !window.parent.document.documentElement.hasAttribute("data-demo-alone"),
  );
  tellTheHub(demo);
} else location.replace("/dashboard/demo/");
