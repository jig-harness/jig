/** A statement that PostgreSQL refused, a connection that gave no answer, or a
 * statement that was never sent. */
export class PostgresFailure extends Error {
  /** PostgreSQL's five-character code, `lost` when the connection ended, or
   * `deadline` when the time to wait for an answer was over. */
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
  readonly code = "paused";

  constructor() {
    super("Hub PostgreSQL connection is paused after a lost answer");
    this.name = "PostgresPaused";
  }
}
