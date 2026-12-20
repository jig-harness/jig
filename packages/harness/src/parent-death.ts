// Scope: starting a program so that the system kills it when the harness
// dies, whatever killed the harness (Linux's parent-death signal). It reaches
// that one program and none of its children; the attempt's guard ends those.
import { programProblem } from "./installed.ts";

/** util-linux's `setpriv`, at its one fixed place: nothing is looked up on PATH. */
const SETPRIV = "/usr/bin/setpriv";

/** The command that runs `program` so, in the same process; undefined without `setpriv`. */
export function dyingWithHarness(
  program: string,
  args: readonly string[],
  setpriv: string = SETPRIV,
): { readonly program: string; readonly args: readonly string[] } | undefined {
  if (programProblem(setpriv, "setpriv") !== undefined) return undefined;
  return {
    program: setpriv,
    args: ["--pdeathsig", "KILL", "--", program, ...args],
  };
}
