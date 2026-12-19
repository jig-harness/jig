import {
  type FixtureMessage,
  HubFixtureError,
  type SentMessage,
} from "./hub-server-data.ts";

type MessageType = FixtureMessage["type"];
type MessageOf<T extends MessageType> = Extract<FixtureMessage, { type: T }>;

export interface InboxWaits {
  /** How long a message may take before its wait fails. */
  readonly messageMs: number;
  /** How long a failed wait listens on, to say whether the message was late or lost. */
  readonly lateMs: number;
}

/**
 * Most messages follow a request at once, and the slowest follows the
 * server's own 2 s request deadline. The rest is room for a loaded host,
 * where the Hub's process or its message can wait seconds for a turn.
 */
export const INBOX_WAITS: InboxWaits = { messageMs: 15_000, lateMs: 10_000 };

/** `result`, or undefined when it takes longer than `ms`. */
export async function within<T>(
  result: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  const { promise: expired, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), ms);
  try {
    return await Promise.race([result, expired]);
  } finally {
    clearTimeout(timer);
  }
}

const nowMs = () => Temporal.Now.instant().epochMilliseconds;

/** Holds the messages an installed Hub sends until a test asks for them. */
export class HubInbox {
  readonly #messages: SentMessage[] = [];
  #onMessage: (() => void) | undefined;
  readonly #waits: InboxWaits;

  constructor(waits: InboxWaits = INBOX_WAITS) {
    this.#waits = waits;
  }

  deliver(sent: SentMessage): void {
    this.#messages.push(sent);
    this.#onMessage?.();
  }

  /**
   * The next `type` message that `matches`, taken from the inbox. `ended`
   * rejects when the Hub exits before the message it is given the name of. A
   * wait that runs out still fails, after listening on to say when the message
   * came, or that it did not.
   */
  async receive<T extends MessageType>(
    type: T,
    ended: (awaited: string) => Promise<never>,
    matches: (message: MessageOf<T>) => boolean = () => true,
  ): Promise<MessageOf<T>> {
    const startedAt = nowMs();
    const found = Promise.withResolvers<SentMessage>();
    this.#onMessage = () => {
      const index = this.#messages.findIndex(
        ({ message }) =>
          message.type === type && matches(message as MessageOf<T>),
      );
      const [sent] = index < 0 ? [] : this.#messages.splice(index, 1);
      if (sent === undefined) return;
      this.#onMessage = undefined;
      found.resolve(sent);
    };
    this.#onMessage();
    const { messageMs, lateMs } = this.#waits;
    const arrival = Promise.race([found.promise, ended(type)]);
    try {
      const sent = await within(arrival, messageMs);
      if (sent !== undefined) return sent.message as MessageOf<T>;
      const late = await within(arrival, lateMs);
      const outcome =
        late === undefined
          ? `it had not arrived ${nowMs() - startedAt} ms after the wait began`
          : `it arrived late, ${nowMs() - startedAt} ms after the wait began; the Hub sent it at ${late.sentAtMs - startedAt} ms`;
      throw new HubFixtureError(
        `timed out waiting ${messageMs} ms for installed Hub ${type}: ${outcome}`,
      );
    } finally {
      this.#onMessage = undefined;
    }
  }
}
