// Scope: starting a program so that the system kills it when the harness
// dies, whatever killed the harness (Linux's parent-death signal). It reaches
// that one program and none of its children; the attempt's guard ends those.
import type { AgentEnd } from "./agent.ts";
import { programProblem } from "./installed.ts";

/** util-linux's `setpriv`, at its one fixed place: nothing is looked up on PATH. */
const SETPRIV = "/usr/bin/setpriv";

/** How a program is started so that it dies with the harness. */
export interface Tied {
  readonly program: string;
  readonly args: readonly string[];
  /** Why the program is started without the signal. */
  readonly problem?: string;
}

/** The command that runs `program` so, in the same process; the program's own command without `setpriv`. */
export function dyingWithHarness(
  program: string,
  args: readonly string[],
  setpriv: string = SETPRIV,
): Tied {
  const problem = programProblem(setpriv, "setpriv");
  return problem === undefined
    ? {
        program: setpriv,
        args: ["--pdeathsig", "KILL", "--", program, ...args],
      }
    : { program, args, problem: problem.reason };
}

/** How `setpriv` begins what it says when the program it was to become could not be started, in any language. */
const NOT_STARTED = /^setpriv: (.+)$/m;

/** `end` with the reason the program never started, when `setpriv` is what ended. */
export function startFailureOf(end: AgentEnd): AgentEnd {
  const hasNotStarted = end.code === 126 || end.code === 127;
  const why = hasNotStarted
    ? NOT_STARTED.exec(end.stderr ?? "")?.[1]
    : undefined;
  return why === undefined ? end : { ...end, failure: why };
}
