/** Failures and counts for one run, with the time to the first failure. */
export class Tally {
  readonly failures: string[] = [];
  readonly counts: Record<string, number> = {};
  /** The identity of each endpoint the exercise completed, once. */
  readonly exercised: string[] = [];
  firstFailureMs: number | null = null;
  private readonly started: number;

  constructor(started: number = performance.now()) {
    this.started = started;
  }

  fail(...found: string[]): void {
    if (found.length > 0 && this.firstFailureMs === null)
      this.firstFailureMs = Math.round(performance.now() - this.started);
    this.failures.push(...found);
  }

  add(name: string, n = 1): void {
    this.counts[name] = (this.counts[name] ?? 0) + n;
  }
}
