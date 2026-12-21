// Scope: the arguments strace shows for one `execve`, decoded for the read
// audit (scripts/trace-reads.ts), which exempts some git reads by their
// arguments and so must never act on a list it saw only in part.

/** One quoted string at the reader's position, closed by its own quote. */
const ARG = /"((?:[^"\\]|\\.)*)"/y;

/**
 * The still-escaped arguments of an `execve` line's `rest`
 * (`"/bin/x", ["x", "a"], ...`), read quote by quote, or undefined when the
 * trace does not show them all: a string strace cut short (`"a"...`), an
 * array it cut short (`, ...]`), or one it printed as an address.
 */
export function execArgv(rest: string): string[] | undefined {
  ARG.lastIndex = 0;
  if (!ARG.exec(rest) || !rest.startsWith(", [", ARG.lastIndex))
    return undefined;
  let at = ARG.lastIndex + 3;
  const args: string[] = [];
  if (rest[at] === "]") return args;
  for (;;) {
    ARG.lastIndex = at;
    const arg = ARG.exec(rest);
    if (!arg) return undefined;
    args.push(arg[1] as string);
    at = ARG.lastIndex;
    if (rest[at] === "]") return args;
    if (!rest.startsWith(", ", at)) return undefined;
    at += 2;
  }
}
