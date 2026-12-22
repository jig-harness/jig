/**
 * Where Jig keeps a person's own files on this machine. It imports nothing of
 * Jig's, so a program that only has to find that directory does not load the
 * configuration reader (`config-layers.ts`) to do it.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

/**
 * A layer-selection variable's value, or undefined when it is unset or
 * blank: how every such variable (`JIG_HOME`, `JIG_OVERLAY`,
 * `JIG_USER_LAYER`) is read, here and by a reader that selects the layers of
 * another machine from that machine's environment.
 */
export function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** The Jig home directory: `JIG_HOME`, else `~/.jig`. */
export function jigHome(env: Env = process.env): string {
  const explicit = nonEmpty(env.JIG_HOME);
  return explicit === undefined ? join(homedir(), ".jig") : resolve(explicit);
}
