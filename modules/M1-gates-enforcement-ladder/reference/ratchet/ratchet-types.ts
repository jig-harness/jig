/** Physical source-file lines above a shared limit. */
export interface FileLinesCounter {
  name: string;
  format: "file-lines";
  /** Maximum physical lines before each additional line counts. */
  limit: number;
  /** Repository-relative file paths to include and optionally exclude. */
  files: string;
  exclude?: string;
  /** Compare each file independently rather than allowing offsetting changes. */
  per?: "file";
}

/** A counter that runs a command. */
interface CommandCounter {
  name: string;
  command: string[];
  /**
   * The command counts the same on every run over the same files: it reads
   * only their names, permissions and contents, never their times, and keeps
   * nothing from one run to the next that could change a count. The gate
   * cannot see this from outside, so whoever wires the command states it, for the versions of its tools that
   * these files pin (a lockfile, a tool version file). It holds once the merge
   * base states the same with the same files; until then, as after a change to
   * one of them, the base is counted twice.
   */
  repeatable?: string[];
}

/**
 * A command printing `{"counts": {"<rule>": {"<file>": n}}}`. With
 * `per: "file"` each file's count is its own ceiling, so moving findings
 * from one file to another fails too.
 */
export interface JsonCounter extends CommandCounter {
  format: "json";
  per?: "file";
}

/** A command, pattern set or source-file size to measure. */
export type Counter =
  | FileLinesCounter
  | JsonCounter
  | (CommandCounter & { format: "biome-json" | "tsc" })
  | {
      name: string;
      format: "grep";
      patterns: Record<string, string>;
      /** Only files whose path matches this pattern (default: all). */
      files?: string;
    };

/** A configuration file whose strictness is compared between the trees. */
export interface ConfigFile {
  path: string;
  kind: "biome" | "tsconfig" | "fallow";
}

export interface RatchetConfig {
  counters: Counter[];
  configs: ConfigFile[];
  /** Files or directories the head's configuration needs (plugins, extends). */
  support?: string[];
}

/** Findings of one tree: rule key → file → count. */
export type Counts = Map<string, Map<string, number>>;

/**
 * One counter's findings: `ratcheted` are those the ratchet holds (Biome's
 * warnings); `all` adds the enforced ones (Biome's errors), so that promoting
 * a rule to an error is not mistaken for loosening it.
 */
export interface Measured {
  ratcheted: Counts;
  all: Counts;
}
