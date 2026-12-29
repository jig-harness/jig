/**
 * The site's motion: when a figure plays, and the one switch that pauses the
 * page. The rules are in styles/motion.css. The layout's head script has
 * already set `data-motion="on"` on <html>, unless the reader asked for
 * reduced motion; without that attribute nothing on the site moves.
 */
const root = document.documentElement;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

export type Motion = "on" | "paused" | "none";

/** Whether the page moves, is paused, or never moves (reduced motion). */
export const motion = (): Motion => {
  const { motion: now } = root.dataset;
  return now === "on" || now === "paused" ? now : "none";
};

const EVENT = "jig:motion";
/** Calls back each time the page's motion changes. */
export const onMotion = (then: (now: Motion) => void): void =>
  document.addEventListener(EVENT, () => then(motion()));

/**
 * Ends what plays once, at its finished picture. A paused page would hold a
 * figure at its start otherwise, with the words that are still to arrive
 * missing.
 */
function settle(scope: Document | Element): void {
  const all =
    scope instanceof Document
      ? scope.getAnimations()
      : scope.getAnimations({ subtree: true });
  for (const animation of all)
    if (
      animation instanceof CSSAnimation &&
      Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))
    )
      animation.finish();
}

export function setMotion(to: Motion): void {
  if (to === motion()) return;
  if (to === "paused") settle(document);
  if (to === "none") delete root.dataset.motion;
  else root.dataset.motion = to;
  labelSwitches();
  document.dispatchEvent(new Event(EVENT));
}

// What a press shows while the page is paused stands at once.
document.addEventListener("animationstart", ({ target }) => {
  if (motion() === "paused" && target instanceof Element) settle(target);
});

// ---------- the pause and replay controls ----------
const SWITCH = "[data-motion-switch]";
const REPLAY = "[data-replay]";

/** Every pause button says what a press does, and leaves with the motion. */
function labelSwitches(): void {
  const now = motion();
  for (const button of document.querySelectorAll<HTMLElement>(SWITCH)) {
    button.hidden = now === "none";
    const label = now === "paused" ? "Play motion" : "Pause motion";
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  for (const button of document.querySelectorAll<HTMLElement>(REPLAY))
    button.hidden = now === "none";
}

/** Plays a figure again from its start. */
function replay(figure: Element): void {
  if (motion() === "none") return;
  setMotion("on");
  for (const animation of figure.getAnimations({ subtree: true }))
    animation.currentTime = 0;
}

document.addEventListener("click", (event) => {
  const { target } = event;
  if (!(target instanceof Element)) return;
  if (target.closest(SWITCH)) setMotion(motion() === "on" ? "paused" : "on");
  const figure = target.closest(REPLAY)?.closest("[data-play]");
  if (figure) replay(figure);
});

// ---------- a figure that goes on by itself ----------
/** Fills a figure's bar while its text is read. */
export const fillBar = (bar: HTMLElement | null, duration: number) =>
  bar?.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
    duration,
  });

/** Plays or holds what a figure waits on; what is over stays over. */
export function playWhile(
  goes: boolean,
  ...waiting: (Animation | undefined)[]
): void {
  for (const one of waiting)
    if (one?.playState === "running" || one?.playState === "paused")
      goes ? one.play() : one.pause();
}

/** Says what a press on a figure's own pause control does
    (components/RunButton.astro). */
export function labelRun(
  figure: HTMLElement,
  run: HTMLButtonElement | null,
  runs: boolean,
): void {
  figure.classList.toggle("halted", !runs);
  if (!run) return;
  run.hidden = motion() === "none";
  run.title = runs ? "Pause motion" : "Play motion";
  run.setAttribute("aria-label", run.title);
}

// ---------- figures play when they come into view ----------
/** Tells a figure when it enters the view and when it has left it. */
export function watchView(figure: Element, seen: (inView: boolean) => void) {
  new IntersectionObserver(
    (entries) => {
      const last = entries.at(-1);
      if (last) seen(last.isIntersecting);
    },
    // A figure counts as seen once its middle band reaches the window's.
    { rootMargin: "-18% 0px -18% 0px" },
  ).observe(figure);
}

for (const figure of document.querySelectorAll<HTMLElement>(
  "[data-play], [data-loop]",
))
  watchView(figure, (inView) => {
    if (inView) {
      // A pause finishes every figure, also those further down. Such a figure
      // still plays from its start when the reader first reaches it.
      if (motion() === "on" && !("seen" in figure.dataset))
        for (const animation of figure.getAnimations({ subtree: true }))
          animation.currentTime = 0;
      figure.dataset.seen = "";
    } else if ("loop" in figure.dataset) delete figure.dataset.seen;
  });

reduced.addEventListener("change", () =>
  setMotion(reduced.matches ? "none" : "on"),
);
labelSwitches();
