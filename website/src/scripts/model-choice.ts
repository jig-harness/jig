/**
 * The figure that chooses a model (components/models/ModelChoice.astro). It
 * goes from one issue to the next by itself, each for as long as its reasons
 * take to read, until the reader sets the issue. Then it stays with theirs;
 * Play lets it go on. The rule is lib/model-choice.ts's.
 */
import { choiceOf, type Issue, SHOWN } from "../lib/model-choice.ts";
import { dwellFor } from "../lib/stepped.ts";
import { motion, onMotion, setMotion, watchView } from "./motion.ts";

function setUp(figure: HTMLElement, form: HTMLFormElement): void {
  const run = figure.querySelector<HTMLButtonElement>("[data-run]");
  const bar = figure.querySelector<HTMLElement>("[data-dwell]");
  const said = figure.querySelector<HTMLElement>("[data-effort-said]");
  const told = figure.querySelector<HTMLElement>("[data-told]");
  let at = 0;
  let auto = motion() !== "none";
  let inView = false;
  let waiting: Animation | undefined;

  const light = (part: string, name: string) => {
    for (const text of figure.querySelectorAll<HTMLElement>(`[data-${part}]`))
      text.classList.toggle("now", text.dataset[part] === name);
  };

  function decide(): void {
    const set = new FormData(form);
    const { reason, level, effort, raise } = choiceOf({
      kind: set.get("kind") as Issue["kind"],
      size: set.get("size") as Issue["size"],
      sensitive: set.has("sensitive"),
      review: set.has("review"),
    });
    light("reason", reason);
    light("raise", String(raise));
    light("effort", effort);
    if (said) said.textContent = `The effort is ${effort}.`;
    figure.dataset.level = level;
    figure.dataset.at = effort;
  }

  function show(issue: Issue): void {
    for (const input of form.querySelectorAll("input"))
      input.checked =
        input.type === "radio"
          ? issue[input.name as "kind" | "size"] === input.value
          : issue[input.name as "sensitive" | "review"];
    decide();
  }

  /** Stays with this issue while it is read, then shows the next. */
  function stand(): void {
    waiting?.cancel();
    if (!auto || motion() === "none") {
      pace();
      return;
    }
    const words = [...figure.querySelectorAll(".stack > .now")]
      .map((text) => text.textContent)
      .join(" ");
    waiting = bar?.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration: dwellFor(words) },
    );
    if (waiting)
      waiting.onfinish = () => {
        at = (at + 1) % SHOWN.length;
        const next = SHOWN[at];
        if (next) show(next);
        stand();
      };
    pace();
  }

  /** Holds the clock while the page is paused or the figure out of view. */
  function pace(): void {
    if (waiting?.playState === "running" || waiting?.playState === "paused")
      motion() === "on" && inView ? waiting.play() : waiting.pause();
    if (!run) return;
    const runs = auto && motion() === "on";
    figure.classList.toggle("halted", !runs);
    run.hidden = motion() === "none";
    run.title = runs ? "Pause motion" : "Play motion";
    run.setAttribute("aria-label", run.title);
  }

  run?.addEventListener("click", () => {
    if (auto && motion() === "on") return setMotion("paused");
    const again = !auto;
    auto = true;
    setMotion("on");
    if (again) stand();
  });
  form.addEventListener("submit", (event) => event.preventDefault());
  form.addEventListener("change", () => {
    auto = false;
    waiting?.cancel();
    // Said from the reader's first choice on, not while it runs by itself.
    told?.setAttribute("aria-live", "polite");
    decide();
    pace();
  });
  onMotion(pace);
  watchView(figure, (seen) => {
    inView = seen;
    pace();
  });

  figure.classList.add("live");
  const [first] = SHOWN;
  if (first) show(first);
  stand();
}

for (const figure of document.querySelectorAll<HTMLElement>("[data-choice]")) {
  const form = figure.querySelector("form");
  if (form) setUp(figure, form);
}
