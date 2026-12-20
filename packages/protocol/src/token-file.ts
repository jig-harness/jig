// Scope: the file that hands a program its access token. The first line is the
// token. A token that ends by itself has its end on the second line, so both
// are replaced at once and a reader knows when to wait for the next token.
export interface StoredToken {
  readonly token: string;
  /** Left out when the file names no end, as for a personal token. */
  readonly endsAt?: Temporal.Instant;
}

const TOKEN = /^[\x21-\x7e]{1,4096}$/;

/** A token this close to its end starts nothing. The hub's admission of an
 * effect takes up to three calls of ten seconds, and the write then has as long
 * again to begin. */
export const LAST_USE_MS = 60_000;

function instantOf(text: string): Temporal.Instant | undefined {
  try {
    return Temporal.Instant.from(text);
  } catch {
    return undefined;
  }
}

/** Undefined when the text does not hold exactly one token. */
export function parseToken(text: string): StoredToken | undefined {
  const [token = "", end, ...more] = text.trim().split("\n");
  if (!TOKEN.test(token) || more.length > 0) return undefined;
  if (end === undefined) return { token };
  const endsAt = instantOf(end);
  return endsAt && { token, endsAt };
}

export const tokenText = ({ token, endsAt }: Required<StoredToken>): string =>
  `${token}\n${endsAt.toString()}\n`;

/** Whether the token has ended, or will have within `ms`. */
export const endsWithin = (
  { endsAt }: StoredToken,
  ms: number,
  now = Temporal.Now.instant(),
): boolean =>
  endsAt !== undefined &&
  endsAt.epochMilliseconds <= now.epochMilliseconds + ms;
