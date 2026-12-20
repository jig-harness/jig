// Scope: what a skill's table of scripts holds. Each skill keeps its own
// table beside its scripts; `command.ts` joins them.

/** Loads a script and gives its entry, which reads `process.argv` as it does when started by itself. */
export type Script = () => Promise<() => Promise<number>>;

/** A skill's scripts by the name a skill text calls them: the file's, without its extension. */
export type Scripts = Readonly<Record<string, Script>>;

/** An entry for a script whose `main` takes its arguments. */
export const taking =
  (main: (argv: string[]) => number | Promise<number>) =>
  async (): Promise<number> =>
    main(process.argv.slice(2));
