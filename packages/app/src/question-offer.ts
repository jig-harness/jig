// Scope: the line in the Inbox that tells once, on a device that gets notices
// already, that there are notices for an agent's questions too. Nobody gets a
// new kind of notice without choosing it, so somebody has to say it exists.
import { h, link } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  browserPushEnv,
  currentSubscription,
  type PushBrowserEnv,
} from "./push-device.ts";
import { relayHref } from "./routes.ts";

const SAID_KEY = "jig-question-notices-said";
/** After a request that told nothing, the Hub is left alone for this long. */
const AGAIN_MS = 60_000;

/** Whether this device was told before. Where nothing can be kept, it counts
 * as told: once too little is better than at each visit. */
function wasSaid(): boolean {
  let said = true;
  try {
    said = window.localStorage.getItem(SAID_KEY) !== null;
  } catch (error) {
    void error;
  }
  return said;
}

function markSaid(): void {
  try {
    window.localStorage.setItem(SAID_KEY, "1");
  } catch (error) {
    void error;
  }
}

/** A person has this page before them, and it is up to date. */
const isRead = ({ phase, authority }: LiveState) =>
  phase === "live" &&
  authority?.principalKind === "human" &&
  document.visibilityState !== "hidden";

export class QuestionOffer {
  readonly #viewer: LiveViewer;
  readonly #show: (line: Node | undefined) => void;
  readonly #env: PushBrowserEnv;
  #scopeEpoch: number;
  /** Whether it is known for this person that the line is of use or not. */
  #isSettled = false;
  #isAsking = false;
  #againAtMs = 0;

  /** `show` puts the line on the page, or takes it away. */
  constructor(
    viewer: LiveViewer,
    show: (line: Node | undefined) => void,
    env: PushBrowserEnv = browserPushEnv(),
  ) {
    this.#show = show;
    this.#env = env;
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
  }

  /** `waits` says that a question from a topic waits for this person. */
  update(state: LiveState, waits: boolean): void {
    const { scopeEpoch } = state;
    if (scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = scopeEpoch;
      this.#isSettled = false;
      this.#isAsking = false;
      this.#againAtMs = 0;
      this.#show(undefined);
    }
    if (this.#isSettled || this.#isAsking || !waits || !isRead(state)) return;
    this.#isSettled = wasSaid();
    if (this.#isSettled || performance.now() < this.#againAtMs) return;
    this.#isAsking = true;
    // A failed read settles nothing: a later update asks again.
    void this.#ask(scopeEpoch)
      .catch(() => false)
      .then((isSettled) => {
        if (scopeEpoch !== this.#scopeEpoch) return;
        this.#isSettled = isSettled;
        this.#isAsking = false;
      });
  }

  /** Shows the line where it is of use. False when that is not known yet,
   * also for a device that gets no notices: that can change at any time. */
  async #ask(scopeEpoch: number): Promise<boolean> {
    const env = this.#env;
    if (!env.hasPushManager || env.permission() !== "granted") return false;
    const { subscription } = await currentSubscription(env);
    if (!subscription || scopeEpoch !== this.#scopeEpoch) return false;
    this.#againAtMs = performance.now() + AGAIN_MS;
    const reply = await this.#viewer.pushConfig(
      subscription.endpoint,
      AbortSignal.timeout(5_000),
    );
    const device = reply.subscription;
    if (scopeEpoch !== this.#scopeEpoch) return false;
    if (!reply.questionNotices) return true;
    if (!device) return false;
    if (device.eventKinds.includes("topic-questions")) return true;
    const line = h(
      "p",
      "question-offer",
      "Jig can also notify this device when an agent has questions for you. ",
      link("Turn it on in Account", relayHref("account"), "inline-link"),
    );
    this.#show(line);
    // Whoever left the Inbox or the app meanwhile has not seen it.
    if (!line.isConnected || !isRead(this.#viewer.state)) return false;
    markSaid();
    return true;
  }
}
