/**
 * The live dashboard of /dashboard/ and /dashboard/demo/. One stand-in for the
 * hub lives in this page (src/demo/hub.ts), and each frame runs the real
 * dashboard against it, so what a visitor does in one shows in the other. The
 * frames load when the visitor comes near; until then a picture of the same
 * screen stands in their place. A control changes the frames and the line
 * under them, and never the page's scroll position, height or address.
 */
import { relayHref } from "../../../packages/app/src/routes.ts";
import type { DemoHub } from "../demo/hub.ts";
import "../demo/host.ts";
import { motion, onMotion } from "./motion.ts";

type Screen = "desktop" | "phone";
const APP = "/dashboard/demo/app/";
/** The frames are this wide before they are scaled. A real phone's own width
 * is left as it is. */
const DESKTOP_WIDTH = 1060;
const PHONE_WIDTH = 390;
const REAL_WIDTH = 288;

const isShown = (element: HTMLElement) => element.offsetParent !== null;

class Demo {
  readonly #root: HTMLElement;
  readonly #hub: DemoHub;
  readonly #holders: ReadonlyMap<Screen, HTMLElement>;
  readonly #said: HTMLElement | null;
  #inView = false;

  constructor(root: HTMLElement, hub: DemoHub) {
    this.#root = root;
    this.#hub = hub;
    this.#said = root.querySelector("[data-demo-said]");
    this.#holders = new Map(
      [...root.querySelectorAll<HTMLElement>("[data-demo-screen]")].map(
        (holder) => [
          holder.dataset.demoScreen === "desktop" ? "desktop" : "phone",
          holder,
        ],
      ),
    );
    window.jigDemo = { hub };
  }

  start(): void {
    const sizes = new ResizeObserver(() => {
      for (const screen of this.#holders.keys()) this.#fit(screen);
      this.#load();
    });
    for (const holder of this.#holders.values()) sizes.observe(holder);
    new IntersectionObserver((entries) => {
      this.#inView = entries.at(-1)?.isIntersecting ?? false;
      this.#run();
    }).observe(this.#root);
    document.addEventListener("visibilitychange", () => this.#run());
    onMotion(() => this.#run());
    this.#root.addEventListener("click", ({ target }) => {
      if (!(target instanceof Element)) return;
      if (target.closest("[data-demo-reset]")) this.#reset();
      const act = target.closest<HTMLElement>("[data-demo-try]");
      if (!act) return;
      for (const other of this.#root.querySelectorAll("[data-demo-try]"))
        other.setAttribute("aria-pressed", String(other === act));
      this.#try(act.dataset.demoTry ?? "");
    });
    for (const button of this.#root.querySelectorAll("button"))
      button.disabled = false;
  }

  /** Time passes while the demo is in view and the page may move. */
  #run(): void {
    this.#hub.run(
      this.#inView &&
        motion() === "on" &&
        document.visibilityState === "visible",
    );
  }

  #startAt(screen: Screen): string {
    const { question } = this.#hub;
    if (screen === "desktop") return relayHref("work", question?.workId);
    return relayHref("inbox", question?.inboxId);
  }

  #frame(screen: Screen): HTMLIFrameElement | undefined {
    return (
      this.#holders.get(screen)?.querySelector<HTMLIFrameElement>("iframe") ??
      undefined
    );
  }

  /** Only a screen that is shown loads the dashboard. */
  #load(): void {
    for (const [screen, holder] of this.#holders) {
      if (this.#frame(screen) || !isShown(holder)) continue;
      const frame = document.createElement("iframe");
      frame.title = `The dashboard on a ${screen}, with sample data`;
      frame.src = APP + this.#startAt(screen);
      holder.append(frame);
      this.#fit(screen);
    }
  }

  #fit(screen: Screen): void {
    const holder = this.#holders.get(screen);
    const frame = this.#frame(screen);
    if (!holder || !frame) return;
    const { clientWidth, clientHeight } = holder;
    const wanted =
      screen === "desktop"
        ? DESKTOP_WIDTH
        : clientWidth < REAL_WIDTH
          ? PHONE_WIDTH
          : clientWidth;
    const scale = clientWidth / wanted;
    frame.style.width = `${wanted}px`;
    frame.style.height = `${clientHeight / scale}px`;
    frame.style.transform = scale === 1 ? "none" : `scale(${scale})`;
  }

  #reset(): void {
    this.#hub.reset();
    for (const holder of this.#holders.values())
      holder.querySelector("iframe")?.remove();
    this.#load();
    for (const button of this.#root.querySelectorAll("[aria-pressed]"))
      button.setAttribute("aria-pressed", "false");
    this.#say("The sample team is back at the start.");
  }

  #say(text: string): void {
    if (this.#said) this.#said.textContent = text;
  }

  /** Open a place in one frame, or in the only one that is shown. */
  #open(wanted: Screen, href: string): Screen {
    const shown = [...this.#holders].flatMap(([screen, holder]) =>
      isShown(holder) ? [screen] : [],
    );
    const screen = shown.includes(wanted) ? wanted : (shown[0] ?? wanted);
    const view = this.#frame(screen)?.contentWindow;
    if (!view) return screen;
    for (const dialog of view.document.querySelectorAll("dialog"))
      dialog.close();
    if (view.location.hash === href)
      view.dispatchEvent(new HashChangeEvent("hashchange"));
    else view.location.replace(APP + href);
    view.dispatchEvent(new Event("demo-open"));
    this.#holders.get(screen)?.animate([{ opacity: 0.55 }, { opacity: 1 }], {
      duration: motion() === "none" ? 0 : 320,
    });
    return screen;
  }

  #try(what: string): void {
    const { question, held, ready } = this.#hub;
    if (what === "question" && question) {
      const at = this.#open("phone", relayHref("inbox", question.inboxId));
      this.#say(
        `The question is open on the ${at}. Choose an answer and send it, and the work starts again.`,
      );
    } else if (what === "held" && held) {
      const at = this.#open("desktop", relayHref("work", held.workId));
      this.#say(
        `This change is open on the ${at}. A person put it on hold, and the same page lifts the hold.`,
      );
    } else if (what === "merge" && ready) {
      const at = this.#open("desktop", relayHref("merge", ready.workId));
      this.#say(
        `A change that is ready is open on the ${at}. Read what it changes, then press Merge.`,
      );
    } else
      this.#say(
        "Nothing like that waits at the moment. Reset brings the sample team back to the start.",
      );
  }
}

async function start(root: HTMLElement): Promise<void> {
  const { DemoHub: Hub } = await import("../demo/hub.ts");
  new Demo(root, new Hub()).start();
}

/** The page itself comes first; then the demo, once it is near the view. */
function whenNear(root: HTMLElement): void {
  const near = new IntersectionObserver(
    (entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      near.disconnect();
      void start(root);
    },
    { rootMargin: "300px 0px" },
  );
  near.observe(root);
}

for (const root of document.querySelectorAll<HTMLElement>("[data-demo]")) {
  if (document.readyState === "complete") whenNear(root);
  else addEventListener("load", () => whenNear(root), { once: true });
}
