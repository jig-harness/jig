// Scope: why a publication ends without a pull request. `failed` means the
// attempt's own work is of no use; `person` means only a person can go on.
import {
  formatPublicationRefusal,
  type PublicationRefusalCode,
} from "@jig/protocol/publication-preview";

export class PublicationProblem extends Error {
  override name = "PublicationProblem";
  readonly ends: "failed" | "person";
  constructor(ends: PublicationProblem["ends"], message: string) {
    super(message);
    this.ends = ends;
  }
}

/** A refusal that only a person can resolve, keyed in `publicationRefusals`. */
export const person = (code: PublicationRefusalCode, detail?: string) =>
  new PublicationProblem("person", formatPublicationRefusal(code, detail));

/** Something outside did not answer, and nothing was changed. Ask again. */
export class Unanswered extends Error {
  override name = "Unanswered";
}

/** Linear refused the whole operation before applying it. */
export class LinearRateLimited extends Unanswered {
  readonly retryAfterMs: number | undefined;
  constructor(retryAfterMs?: number) {
    super("Linear rate limit");
    this.retryAfterMs = retryAfterMs;
  }
}

/** Why an issue keeps the state it has. Thrown before a write is sent. */
export class StateStays extends Error {
  override name = "StateStays";
}
