// Scope: one request at a time for a panel, with the reason the last one
// failed. Stopping a task drops its late result.
export class OneTask {
  readonly #changed: () => void;
  readonly #reason: (error: unknown) => string;
  #controller: AbortController | undefined;
  message: string | undefined;

  constructor(changed: () => void, reason: (error: unknown) => string) {
    this.#changed = changed;
    this.#reason = reason;
  }

  get busy(): boolean {
    return this.#controller !== undefined;
  }

  /** Starts `work`, or does nothing while another task runs. */
  run(work: (signal: AbortSignal) => Promise<unknown>): void {
    if (this.#controller) return;
    const controller = new AbortController();
    this.#controller = controller;
    this.message = undefined;
    this.#changed();
    void work(controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) this.message = this.#reason(error);
      })
      .finally(() => {
        if (this.#controller === controller) this.#controller = undefined;
        this.#changed();
      });
  }

  stop(): void {
    this.#controller?.abort();
    this.#controller = undefined;
    this.message = undefined;
  }
}
