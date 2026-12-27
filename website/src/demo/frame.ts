// Runs in a frame before the dashboard's own script and stands between it and
// the browser. Calls go to the demo's hub in the page around the frame, and
// nothing goes to a network. The dashboard itself is unchanged.
import { relayRoute } from "../../../packages/app/src/routes.ts";
import type { DemoHost } from "./host.ts";

/** How long after a press nothing new comes by itself. */
const ACTIVE_MS = 8_000;
/** Where the list's first row of buttons stands below the menu. */
const LIST_TOP = 146;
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

/** Work opens with the past day's figures. The list is what moves here, and
 * the figures are one scroll above it. */
function toTheList() {
  if (!location.hash.startsWith("#work/") || innerWidth <= 980) return;
  const list = document.querySelector(".work-list, .work-groups");
  if (list) scrollBy({ top: list.getBoundingClientRect().top - LIST_TOP });
}

/** The page shows the frame in place of its picture once it has something to
 * show. */
function shown() {
  const frame = window.frameElement;
  if (!frame || frame.hasAttribute("data-ready")) return;
  toTheList();
  frame.setAttribute("data-ready", "");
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
    if (body.includes('"viewer.snapshot"')) setTimeout(shown, 250);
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
  if (!embedded) return;
  history.pushState = history.replaceState.bind(history);
  // The app also writes to location.hash, which only this event sees.
  window.navigation?.addEventListener("navigate", (event) => {
    if (event.navigationType !== "push" || !event.hashChange) return;
    event.preventDefault();
    location.replace(event.destination.url);
  });
}

/** Where a box ends up when just enough scrolls to show all of it. */
const byNearest = (top: number, bottom: number, height: number): number =>
  top < 0 ? top : bottom > height ? Math.min(top, bottom - height) : 0;

const scrolls = (box: Element): boolean =>
  box.scrollHeight > box.clientHeight &&
  /auto|scroll/.test(getComputedStyle(box).overflowY);

/** Bring an element into view without moving the page around the frame, which
 * the browser's own way does. */
function showHere(
  element: Element,
  { block = "start" }: ScrollIntoViewOptions,
) {
  for (
    let box = element.parentElement;
    box && box !== document.body;
    box = box.parentElement
  ) {
    if (!scrolls(box)) continue;
    const outer = box.getBoundingClientRect();
    const { top, bottom } = element.getBoundingClientRect();
    box.scrollTop += byNearest(
      top - outer.top,
      bottom - outer.top,
      box.clientHeight,
    );
  }
  const { top, bottom, height } = element.getBoundingClientRect();
  const margin =
    Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0;
  if (block === "start") scrollBy(0, top - margin);
  else if (block === "center") scrollBy(0, top - (innerHeight - height) / 2);
  else scrollBy(0, byNearest(top - margin, bottom, innerHeight));
}

function scrollHere() {
  const { focus } = HTMLElement.prototype;
  HTMLElement.prototype.focus = function (options) {
    focus.call(this, { ...options, preventScroll: true });
    if (!options?.preventScroll) showHere(this, { block: "nearest" });
  };
  Element.prototype.scrollIntoView = function (options) {
    showHere(this, typeof options === "object" ? options : {});
  };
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
  scrollHere();
  tellTheHub(demo);
  // The page around the frame opened a place in it.
  addEventListener("demo-open", () => setTimeout(toTheList, 200));
} else location.replace("/dashboard/demo/");
