/**
 * A figure that tells something in steps (components/Walk.astro). It plays
 * once when it comes into view, each step for as long as its text takes to
 * read, and stops at the last. A press on a step shows that step and leaves
 * it there; Play goes on from there, or from the start again after the last.
 * The controls and the texts are scripts/pick.ts's.
 */
import { dwellFor, shownAt } from "../lib/stepped.ts";
import {
  fillBar,
  labelRun,
  motion,
  onMotion,
  playWhile,
  setMotion,
  watchView,
} from "./motion.ts";
import { choose } from "./pick.ts";

function setUp(figure: HTMLElement): void {
  const texts = [...figure.querySelectorAll<HTMLElement>("[data-for]")];
  const parts = [...figure.querySelectorAll<SVGElement>("[data-from]")];
  const run = figure.querySelector<HTMLButtonElement>("[data-run]");
  const bar = figure.querySelector<HTMLElement>("[data-dwell]");
  const last = texts.length - 1;
  if (last < 0 || !run || !bar) return;

  let at = 0;
  /** Whether it goes on by itself: until the end, or the reader's press. */
  let auto = true;
  let inView = false;
  /** Whether the choice being made is the figure's own. */
  let own = false;
  let waiting: Animation | undefined;

  /** Draws the figure as it stands at the chosen step. */
  function draw(): void {
    const to = texts.findIndex((t) => t.dataset.for === figure.dataset.picked);
    figure.classList.toggle("forward", to > at);
    at = Math.max(0, to);
    figure.dataset.step = String(at + 1);
    for (const part of parts) {
      const { shown, now } = shownAt(part.dataset, at + 1);
      part.classList.toggle("shown", shown);
      part.classList.toggle("now", now);
    }
  }

  function show(to: number): void {
    own = true;
    choose(figure, texts[to]?.dataset.for ?? "");
    own = false;
  }

  /** Stays at the step while it is read, then shows the next. */
  function stand(): void {
    waiting?.cancel();
    waiting = undefined;
    if (!auto || motion() === "none") return;
    if (at === last) auto = false;
    else {
      waiting = fillBar(bar, dwellFor(texts[at]?.textContent ?? ""));
      if (waiting)
        waiting.onfinish = () => {
          show(at + 1);
          stand();
        };
    }
    pace();
  }

  /** Holds the clock while the page is paused or the figure out of view. */
  function pace(): void {
    playWhile(motion() === "on" && inView, waiting);
    labelRun(figure, run, auto && motion() === "on");
  }

  run.addEventListener("click", () => {
    if (auto && motion() === "on") return setMotion("paused");
    const again = !auto;
    auto = true;
    if (again && at === last) show(0);
    setMotion("on");
    if (again) stand();
  });
  figure.addEventListener("jig:pick", () => {
    draw();
    if (own) return;
    auto = false;
    waiting?.cancel();
    pace();
  });
  onMotion(() => {
    // A page that opened with reduced motion has no clock to go on with.
    if (!waiting) stand();
    pace();
  });
  watchView(figure, (seen) => {
    inView = seen;
    pace();
  });

  // An address that names a step opens the figure there, and it stays.
  auto = !texts.some((t) => t.id && t.id === location.hash.slice(1));
  draw();
  figure.classList.add("walks");
  // With reduced motion nothing will play, so the finished picture stands.
  if (auto && motion() === "none") show(last);
  stand();
  pace();
}

for (const figure of document.querySelectorAll<HTMLElement>("[data-walk]"))
  setUp(figure);
