// Scope: what the GitHub registry adapter keeps in memory, up to a bound.

/** A map that forgets its oldest entries once its values together weigh more than `limit`. */
export class Held<T> {
  readonly #entries = new Map<string, T>();
  readonly #limit: number;
  readonly #weigh: (key: string, value: T) => number;
  #weight = 0;

  constructor(limit: number, weigh: (key: string, value: T) => number) {
    this.#limit = limit;
    this.#weigh = weigh;
  }

  get(key: string): T | undefined {
    return this.#entries.get(key);
  }

  set(key: string, value: T): void {
    this.#drop(key);
    this.#entries.set(key, value);
    this.#weight += this.#weigh(key, value);
    for (const oldest of this.#entries.keys()) {
      if (this.#weight <= this.#limit) return;
      this.#drop(oldest);
    }
  }

  #drop(key: string): void {
    const value = this.#entries.get(key);
    if (value === undefined) return;
    this.#entries.delete(key);
    this.#weight -= this.#weigh(key, value);
  }
}
