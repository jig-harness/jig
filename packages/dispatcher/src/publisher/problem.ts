// Scope: why a publication ends without a pull request. `failed` means the
// attempt's own work is of no use; `person` means only a person can go on.
export class PublicationProblem extends Error {
  override name = "PublicationProblem";
  readonly ends: "failed" | "person";
  constructor(ends: PublicationProblem["ends"], message: string) {
    super(message);
    this.ends = ends;
  }
}

/** Something outside did not answer, and nothing was changed. Ask again. */
export class Unanswered extends Error {
  override name = "Unanswered";
}

/** Why an issue keeps the state it has. Thrown before a write is sent. */
export class StateStays extends Error {
  override name = "StateStays";
}
