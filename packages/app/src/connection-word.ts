// Scope: what the bar at the top says of the connection. Only `phase` decides
// what a person may do; this decides when a wait is worth a word. Rows that the
// Hub does not confirm always say when it last did.
import type { Phase } from "./viewer-rules.ts";
import { deviceNow } from "./wall-time.ts";

const words: Record<Phase, string> = {
  connecting: "Connecting",
  "catching-up": "Syncing",
  live: "Live",
  busy: "Jig busy",
  offline: "Offline",
  unavailable: "Access unavailable",
};

/** A wait has only that time, and no word, this long. On a phone's connection a return takes
 * 0.5 to 1.3 seconds, so a word before two seconds would only blink. */
export const QUIET_MS = 2_000;

export interface Connection {
  readonly phase: Phase;
  readonly hasRows: boolean;
  readonly confirmedAtMs: number | undefined;
}

export interface Said {
  readonly text: string;
  /** `quiet` while the wait is too short to speak of. */
  readonly mark: Phase | "quiet";
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dated = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
});

/** The time of day, with its date once that is not today's. */
function moment(ms: number, nowMs: number): string {
  const time = clock.format(ms);
  const day = dated.format(ms);
  return day === dated.format(nowMs) ? time : `${day}, ${time}`;
}

export class ConnectionWord {
  readonly #due: () => void;
  readonly #mark: () => number;
  readonly #now: () => number;
  /** When the wait began: at the first word after "Live", or at the start. */
  #since: number;
  #live = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `due` runs when a wait has become worth a word. */
  constructor(
    due: () => void,
    mark: () => number = () => performance.now(),
    now: () => number = deviceNow,
  ) {
    this.#due = due;
    this.#mark = mark;
    this.#now = now;
    this.#since = mark();
  }

  /** The person looks at the page again: the wait starts for them now. */
  looked(): void {
    this.#since = this.#mark();
  }

  update({ phase, hasRows, confirmedAtMs }: Connection): Said {
    clearTimeout(this.#timer);
    if (phase === "live" || phase === "unavailable") {
      this.#live = true;
      return { text: words[phase], mark: phase };
    }
    if (this.#live) this.looked();
    this.#live = false;
    const left = QUIET_MS - (this.#mark() - this.#since);
    const at = hasRows ? confirmedAtMs : undefined;
    const age = at === undefined ? "" : `as of ${moment(at, this.#now())}`;
    if (left > 0) {
      this.#timer = setTimeout(this.#due, Math.ceil(left));
      return { text: age, mark: "quiet" };
    }
    return {
      text: [words[phase], age].filter(Boolean).join(" · "),
      mark: phase,
    };
  }

  dispose(): void {
    clearTimeout(this.#timer);
  }
}
