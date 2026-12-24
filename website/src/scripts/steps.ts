/**
 * Moves the home page's scene (components/StepScene.astro). The light goes
 * from station to station and stops at each while its sentence is read. A
 * press on a station, or an arrow key on one, takes the light there and leaves
 * it there; Play lets it go on. The address and the page stay as they are.
 */
import { motion, onMotion, setMotion, watchView } from "./motion.ts";

/** How long the light stands at a station: time to find the sentence, then to
 *  read it at 260 words a minute. Pause is there for whoever needs longer. */
const dwellFor = (text: string): number =>
  1200 + text.trim().split(/\s+/).length * 230;
/** The light's pace, in the drawing's units per millisecond. */
const PACE = 0.1;

/** A stretch of the light's way: along which path, from where to where, each
 *  a share of the path's length. */
interface Leg {
  light: number;
  from: number;
  to: number;
}

const pathOf = (light: SVGGElement): SVGPathElement => {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    /path\(["'](.+?)["']\)/.exec(light.style.offsetPath)?.[1] ?? "",
  );
  return path;
};

/** The share of a path's length at which it comes closest to a point. */
function shareAt(path: SVGPathElement, x: number, y: number): number {
  const length = path.getTotalLength();
  let best = { share: 0, off: Number.POSITIVE_INFINITY };
  for (let at = 0; at <= length; at += 2) {
    const p = path.getPointAtLength(at);
    const off = Math.hypot(p.x - x, p.y - y);
    if (off < best.off) best = { share: at / length, off };
  }
  return best.share;
}

function setUp(root: HTMLElement): void {
  const machines = [...root.querySelectorAll<SVGGElement>("[data-station]")];
  const labels = [...root.querySelectorAll<HTMLButtonElement>("[data-go]")];
  const lines = [...root.querySelectorAll<HTMLElement>("[data-step]")];
  const lights = [...root.querySelectorAll<SVGGElement>("[data-light]")];
  const dwell = root.querySelector<HTMLElement>("[data-dwell]");
  const run = root.querySelector<HTMLButtonElement>("[data-run]");
  if (!dwell || !run || lights.length !== 2) return;

  // ---------- where each station lies on the light's way ----------
  const ids = machines.map((m) => m.dataset.station ?? "");
  const paths = lights.map(pathOf);
  const lengths = paths.map((p) => p.getTotalLength());
  const LOOP_FROM = ids.indexOf("check");
  const LOOP_AT = ids.indexOf("repair");
  const onLine = machines.map((m) => {
    const at = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(
      m.getAttribute("transform") ?? "",
    );
    return paths[0] ? shareAt(paths[0], Number(at?.[1]), Number(at?.[2])) : 0;
  });
  const share = (i: number) => onLine[i] ?? 0;
  /** The way from one station to another; Repair hangs on Check by its loop. */
  function way(from: number, to: number): Leg[] {
    if (from === to) return [];
    if (to === LOOP_AT)
      return [...way(from, LOOP_FROM), { light: 1, from: 0, to: 0.5 }];
    if (from === LOOP_AT)
      return [{ light: 1, from: 0.5, to: 1 }, ...way(LOOP_FROM, to)];
    return [{ light: 0, from: share(from), to: share(to) }];
  }

  // ---------- the scene's state ----------
  let at = 0;
  /** Whether the light goes on by itself. */
  let auto = true;
  let inView = false;
  let trip = 0;
  let moving: Animation | undefined;
  let waiting: Animation | undefined;

  const show = (light: number) => {
    for (const [i, g] of lights.entries())
      g.style.visibility = i === light ? "visible" : "hidden";
  };

  /** Lights a station and shows its sentence. */
  function light(i: number): void {
    at = i;
    for (const [n, m] of machines.entries()) {
      m.classList.toggle("on", n === i);
      m.classList.toggle("dim", n !== i);
    }
    for (const [n, a] of labels.entries())
      a.setAttribute("aria-pressed", String(n === i));
    for (const [n, li] of lines.entries()) li.classList.toggle("now", n === i);
  }

  async function follow(legs: readonly Leg[]): Promise<void> {
    for (const leg of legs) {
      const g = lights[leg.light];
      const length = lengths[leg.light];
      if (!g || !length) continue;
      show(leg.light);
      moving = g.animate(
        [
          { offsetDistance: `${leg.from * 100}%` },
          { offsetDistance: `${leg.to * 100}%` },
        ],
        {
          duration: (Math.abs(leg.to - leg.from) * length) / PACE,
          easing: "cubic-bezier(.45,.05,.4,1)",
          fill: "forwards",
        },
      );
      pace();
      await moving.finished;
    }
  }

  /** Takes the light along a way, then lights the station at its end. */
  async function travel(legs: readonly Leg[], to: number): Promise<void> {
    const mine = ++trip;
    moving?.cancel();
    waiting?.cancel();
    if (motion() === "on") {
      try {
        await follow(legs);
      } catch {
        return; // cancelled: another trip has begun
      }
      if (mine !== trip) return;
    } else show(-1);
    light(to);
    if (auto && motion() !== "none") stand();
  }

  /** Waits at the station, then goes on; from the last one, off the line and
   *  in again at its start. */
  function stand(): void {
    const text = lines[at]?.textContent ?? "";
    waiting = dwell?.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration: dwellFor(text) },
    );
    if (!waiting) return;
    waiting.onfinish = () => {
      const last = at === machines.length - 1;
      void travel(
        last
          ? [
              { light: 0, from: share(at), to: 1 },
              { light: 0, from: 0, to: share(0) },
            ]
          : way(at, at + 1),
        last ? 0 : at + 1,
      );
    };
    pace();
  }

  /** Holds what runs while the page is paused or the scene is out of view. */
  function pace(): void {
    const go = motion() === "on" && inView;
    for (const a of [moving, waiting])
      if (a && a.playState !== "finished" && a.playState !== "idle")
        go ? a.play() : a.pause();
  }

  /** The reader takes over: the light goes to a station and stays. */
  function go(to: number): void {
    if (to < 0 || to >= machines.length) return;
    const from = at;
    auto = false;
    name();
    // From here on the sentence is said, since the reader asked for it.
    lines[0]?.parentElement?.setAttribute("aria-live", "polite");
    light(to);
    void travel(way(from, to), to);
  }

  /** The middle button: pauses the page, or lets the light go on. */
  function name(): void {
    const runs = auto && motion() === "on";
    root.classList.toggle("halted", !runs);
    if (!run) return;
    run.hidden = motion() === "none";
    root.querySelector("[data-hint]")?.removeAttribute("hidden");
    run.title = runs ? "Pause motion" : "Play motion";
    run.setAttribute("aria-label", run.title);
  }

  run.addEventListener("click", () => {
    if (auto && motion() === "on") return setMotion("paused");
    setMotion("on");
    if (!auto) {
      auto = true;
      stand();
    }
    name();
  });
  onMotion(() => {
    if (motion() === "none") void travel([], at);
    name();
    pace();
  });
  root.addEventListener("click", (event) => {
    const { target } = event;
    if (!(target instanceof Element)) return;
    const label = target.closest<HTMLElement>("[data-go]");
    if (label) go(ids.indexOf(label.dataset.go ?? ""));
  });
  root.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const next = by && labels[at + by];
    if (!next || !labels.some((l) => l === event.target)) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
    go(at + by);
  });

  // ---------- begin ----------
  root.classList.add("live");
  for (const label of labels) label.disabled = false;
  name();
  // An address that names a step opens the scene at it.
  const asked = ids.indexOf(location.hash.slice(1));
  if (asked >= 0) {
    auto = false;
    name();
    light(asked);
    show(-1);
  } else {
    light(0);
    void travel([{ light: 0, from: 0, to: share(0) }], 0);
  }
  watchView(root, (seen) => {
    inView = seen;
    pace();
  });
}

for (const root of document.querySelectorAll<HTMLElement>("[data-steps]"))
  setUp(root);
