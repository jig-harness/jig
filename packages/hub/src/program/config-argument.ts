// Scope: the one argument of `start` and `provision`: the configuration file.
import { type Config, readConfig } from "./config.ts";
import { checked, Refusal } from "./failure.ts";

export function configFile(args: string[]): string {
  const [file] = args;
  if (!file || args.length !== 1) throw new Refusal("invalid-configuration");
  return file;
}

/** The settings of a start, or why there are none: that is logged first. */
export function startupConfig(
  args: string[],
): { ok: true; config: Config } | { ok: false; error: unknown } {
  try {
    return {
      ok: true,
      config: checked("invalid-configuration", () =>
        readConfig(configFile(args), "start"),
      ),
    };
  } catch (error) {
    return { ok: false, error };
  }
}
