/** A statement that PostgreSQL refused, or a connection that gave no answer. */
export class PostgresFailure extends Error {
  /** PostgreSQL's five-character code, or `lost` when the answer is missing. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PostgresFailure";
    this.code = code;
  }
}

/** What became of the last decision can't be found out, so nothing more is
 * decided or read here. */
export class PostgresPaused extends Error {
  constructor() {
    super("Hub PostgreSQL connection is paused after a lost answer");
    this.name = "PostgresPaused";
  }
}
