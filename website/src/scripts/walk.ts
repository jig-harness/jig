/**
 * A figure that tells something in steps (components/Walk.astro). It plays
 * once when it comes into view, each step for as long as its text takes to
 * read, and stops at the last. A press on a step shows that step and leaves
 * it there; Play goes on from there, or from the start again after the last.
 * The controls and the texts are scripts/pick.ts's.
 */
import { shownAt } from "../lib/stepped.ts";
import { motion, onMotion, setMotion, watchView } from "./motion.ts";
import { choose } from "./pick.ts";

/** Reading time at about 200 words a minute, with time to find the change. */
const dwellFor = (text: string): number =>
  1800 + text.trim().split(/\s+/).length * 290;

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
      waiting = bar?.animate(
        [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
        { duration: dwellFor(texts[at]?.textContent ?? "") },
      );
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
    if (waiting?.playState === "running" || waiting?.playState === "paused")
      motion() === "on" && inView ? waiting.play() : waiting.pause();
    const runs = auto && motion() === "on";
    if (!run) return;
    figure.classList.toggle("halted", !runs);
    run.hidden = motion() === "none";
    run.title = runs ? "Pause motion" : "Play motion";
    run.setAttribute("aria-label", run.title);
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
  onMotion(pace);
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
