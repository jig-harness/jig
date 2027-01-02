// Retry records for the browser's signed-in person.
import {
  DECISION_ROUTES,
  type DecisionAnswer,
  type DecisionLater,
  type DecisionTell,
} from "@jig/protocol/decision-calls";
import type { LiveState } from "./live-viewer.ts";
import { randomHex, ViewerRefusal } from "./protocol.ts";
import { deviceNow } from "./wall-time.ts";

const KEEP_MS = 24 * 60 * 60_000;

export type Press =
  | { readonly act: "answer"; readonly asked: DecisionAnswer }
  | { readonly act: DecisionTell["act"]; readonly asked: DecisionTell }
  | { readonly act: "later"; readonly asked: DecisionLater };
export type Act = Press["act"];
export type PendingPress = Press & {
  readonly token: string;
  /** A device copy expires a day after the first press. */
  readonly expiresAtMs?: number;
  /** Another press took up this key before the first one's fate was known. */
  readonly shared?: true;
};

export function pendingPress(press: Press): PendingPress {
  const { asked } = press;
  return {
    ...press,
    token: "idempotencyKey" in asked ? asked.idempotencyKey : randomHex(16),
  };
}

async function toKeep(
  press: PendingPress,
  scope: string,
): Promise<PendingPress> {
  const { asked, token } = press;
  const expiresAtMs = deviceNow() + KEEP_MS;
  if (!("text" in asked)) return { ...press, expiresAtMs };
  // The scope includes the random mark made once for this device's sign-in.
  const bytes = new TextEncoder().encode(
    JSON.stringify([scope, asked.askId, asked.text]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const text = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { act: "words", asked: { ...asked, text }, token, expiresAtMs };
}

/** A repeat of the same words keeps the answer number they were first about. */
export function samePress(one: Press, other: Press): boolean {
  const terms = ({ act, asked }: Press) => {
    if ("later" in asked) return [act, asked.askId, asked.later];
    return [
      act,
      asked.askId,
      asked.revision,
      asked.digest,
      ...("option" in asked ? [asked.option, asked.answerSeen] : []),
      ...("text" in asked ? [asked.text] : []),
    ];
  };
  return JSON.stringify(terms(one)) === JSON.stringify(terms(other));
}

/** The stored copy identifies a press; the text always comes from the reader. */
export function toSend<P extends Press>(fresh: P, pending: PendingPress): P {
  const { asked } = fresh;
  return {
    act: fresh.act,
    asked: {
      ...pending.asked,
      ...("text" in asked ? { text: asked.text } : {}),
    },
  } as P;
}

function hasPressTerms(
  value: unknown,
  now: number,
): value is {
  token: string;
  act: unknown;
  asked: unknown;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "token" in value &&
    typeof value.token === "string" &&
    "expiresAtMs" in value &&
    typeof value.expiresAtMs === "number" &&
    value.expiresAtMs > now &&
    value.expiresAtMs <= now + KEEP_MS &&
    "act" in value &&
    "asked" in value
  );
}

function isPending(value: unknown, now: number): value is PendingPress {
  if (!hasPressTerms(value, now)) return false;
  const { act, asked } = value;
  const frame = { v: 1, id: value.token, payload: asked };
  if (act === "answer") {
    const answer = { ...frame, kind: "decision.answer" };
    return (
      DECISION_ROUTES["decision.answer"].request.check(answer) &&
      answer.payload.idempotencyKey === value.token
    );
  }
  if (act === "later")
    return DECISION_ROUTES["decision.later"].request.check({
      ...frame,
      kind: "decision.later",
    });
  const tell = { ...frame, kind: "decision.tell" };
  return (
    DECISION_ROUTES["decision.tell"].request.check(tell) &&
    tell.payload.act === act &&
    tell.payload.idempotencyKey === value.token &&
    (tell.payload.act !== "words" || /^[0-9a-f]{64}$/.test(tell.payload.text))
  );
}

function read(value: unknown, scope: string): readonly PendingPress[] {
  if (
    typeof value !== "object" ||
    value === null ||
    !("scope" in value) ||
    value.scope !== scope ||
    !("presses" in value) ||
    !Array.isArray(value.presses)
  )
    return [];
  const now = deviceNow();
  return value.presses.every((press) => isPending(press, now))
    ? value.presses
    : value.presses.filter((press) => isPending(press, now));
}

export interface PressRecords {
  editPresses(change: (kept: unknown) => unknown): Promise<void>;
}

export class DecisionPresses {
  readonly #records: PressRecords | undefined;
  readonly #signIn: () => string | undefined;
  /** Presses with a receipt, also where the browser did not remove them. */
  readonly #settled = new Set<string>();

  constructor(
    records: PressRecords | undefined,
    signIn: () => string | undefined,
  ) {
    this.#records = records;
    this.#signIn = signIn;
  }

  scope(authority: LiveState["authority"]): string | undefined {
    // All current supported browsers provide a database, and Web Locks on
    // HTTPS. Without either, only the open card remembers a press.
    if (
      !this.#records ||
      !navigator.locks ||
      authority?.principalKind !== "human"
    )
      return undefined;
    const mark = this.#signIn();
    const { instanceId, principalId, grantRevision, scopeDigest } = authority;
    return (
      mark &&
      JSON.stringify([
        mark,
        instanceId,
        principalId,
        grantRevision,
        scopeDigest,
      ])
    );
  }

  /** These have their receipt, so no later press repeats them. */
  settle(tokens: Iterable<string>): void {
    for (const token of tokens) this.#settled.add(token);
  }

  #open(presses: readonly PendingPress[]): readonly PendingPress[] {
    const isOpen = ({ token }: PendingPress) => !this.#settled.has(token);
    return presses.every(isOpen) ? presses : presses.filter(isOpen);
  }

  /** Change the retry record in one browser transaction across tabs. */
  async edit(
    scope: string,
    current: () => boolean,
    change: (presses: readonly PendingPress[]) => readonly PendingPress[] = (
      presses,
    ) => presses,
  ): Promise<readonly PendingPress[] | undefined> {
    if (!this.#records) throw new ViewerRefusal("press-storage-unavailable");
    let result: readonly PendingPress[] | undefined;
    await this.#records.editPresses((value) => {
      if (!current()) return value;
      result = change(this.#open(read(value, scope)));
      if (!result.length) return undefined;
      if (
        typeof value === "object" &&
        value !== null &&
        "presses" in value &&
        result === value.presses
      )
        return value;
      return { scope, presses: result };
    });
    return result;
  }

  async reserve(scope: string, press: PendingPress, current: () => boolean) {
    const fresh = await toKeep(press, scope);
    let earlier: PendingPress | undefined;
    const kept = await this.edit(scope, current, (all) => {
      earlier = all.find((old) => samePress(old, fresh));
      if (!earlier) return [...all, fresh];
      if (earlier.shared) return all;
      const taken: PendingPress = { ...earlier, shared: true };
      return all.map((old) => (old === earlier ? taken : old));
    });
    return (
      kept && { sent: earlier ?? fresh, kept, earlier: earlier !== undefined }
    );
  }
}

/** A page from before the retry records joined the kept view can leave keys
 * in site storage. They do not have a sign-in or a lifetime. */
export function discardLegacyPresses(
  storage: Pick<Storage, "removeItem">,
): void {
  try {
    for (const key of Object.keys(storage))
      if (key.startsWith("jig:decision-presses:")) storage.removeItem(key);
  } catch {
    // A browser that blocks storage may also block removal.
  }
}
