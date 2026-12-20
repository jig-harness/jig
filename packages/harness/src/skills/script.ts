// Scope: what a skill's table of scripts holds. Each skill keeps its own
// table beside its scripts; `command.ts` joins them.

/** Runs a script: it reads `process.argv` as it does when started by itself, and answers with its exit code. */
type Run = () => Promise<number>;

/** A script that names itself in its own messages otherwise than by the name it is called with. */
interface Named {
  readonly label: string;
  readonly run: Run;
}

/** Loads a script and gives its entry. */
export type Script = () => Promise<Run | Named>;

/** A skill's scripts by the name a skill text calls them: the file's, without its extension. */
export type Scripts = Readonly<Record<string, Script>>;

/** The entry of a script whose `main` takes the arguments after its name. */
export const given =
  (main: (args: string[]) => number | Promise<number>): Run =>
  async () =>
    main(process.argv.slice(2));
