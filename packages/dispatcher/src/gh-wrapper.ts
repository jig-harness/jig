// Scope: the credential wrapper a host may name as its `gh`
// (packages/hub/README.md § A credential wrapper for the host's gh). It
// admits only the GitHub API reads the host builds in gh-calls.ts and refuses
// every other argument vector with "limited to configured GitHub reads"; then
// it runs the real `gh`. Its admission rules are written out separately from
// the call table so a test can catch a call shape the wrapper would refuse.
import { spawnSync } from "node:child_process";

/** The text every refusal carries, so a refusal from the wrapper is told from
 * one GitHub sent. */
export const WRAPPER_LIMIT = "limited to configured GitHub reads";

const REPO = "[A-Za-z0-9._-]+/[A-Za-z0-9._-]+";
const ID = "[1-9][0-9]*";

/** The REST paths the wrapper admits, one repository's reads only. */
const REST_PATHS: readonly RegExp[] = [
  new RegExp(`^repos/${REPO}/issues/${ID}$`),
  new RegExp(`^repos/${REPO}/issues/${ID}/issue-field-values\\?per_page=100$`),
  new RegExp(
    `^repos/${REPO}/issues/${ID}/comments\\?per_page=[1-9][0-9]*&page=[1-9][0-9]*$`,
  ),
  new RegExp(
    `^repos/${REPO}/issues\\?state=all&sort=created&direction=desc&per_page=100&since=[^&\\s]+$`,
  ),
  new RegExp(`^repos/${REPO}/pulls/${ID}$`),
  new RegExp(`^repos/${REPO}/actions/jobs/${ID}/logs$`),
  new RegExp(`^repos/${REPO}/actions/jobs/${ID}$`),
  new RegExp(
    `^repos/${REPO}/actions/runs/${ID}/attempts/${ID}/jobs\\?per_page=100$`,
  ),
  new RegExp(`^repos/${REPO}/check-runs/${ID}$`),
];

/** The `gh api` flags that may precede a REST path, in its only admitted
 * order. A flag anywhere else is refused. */
const REST_FLAGS: readonly (readonly string[])[] = [
  [],
  ["--method", "GET"],
  ["--include", "--method", "GET"],
  ["--paginate", "--slurp"],
  ["--allow-escape-sequences"],
];

const QUERY = /^query=.+$/s;
const THREAD_ID = /^ids\[\]=[^\s]+$/;

const refusal = (args: readonly string[]): string =>
  `gh-wrapper refused \`gh ${args.join(" ")}\`: ${WRAPPER_LIMIT}`;

/** `undefined` when the wrapper admits `args` (the words after `gh`), else
 * the refusal it answers with. */
export function admissionProblem(args: readonly string[]): string | undefined {
  if (args[0] !== "api") return refusal(args);
  if (args[1] === "graphql") return graphqlProblem(args.slice(2), args);
  for (const flags of REST_FLAGS) {
    if (args.length !== 2 + flags.length) continue;
    if (!flags.every((flag, at) => args[1 + at] === flag)) continue;
    const path = args[args.length - 1] ?? "";
    if (REST_PATHS.some((pathPattern) => pathPattern.test(path)))
      return undefined;
  }
  return refusal(args);
}

const flagPair = (
  rest: readonly string[],
  at: number,
  value: RegExp,
): boolean => rest[at] === "-f" && value.test(rest[at + 1] ?? "");

function graphqlProblem(
  rest: readonly string[],
  args: readonly string[],
): string | undefined {
  if (rest.length < 4 || (rest.length - 2) % 2 !== 0) return refusal(args);
  if (!flagPair(rest, 0, QUERY)) return refusal(args);
  for (let at = 2; at < rest.length; at += 2)
    if (!flagPair(rest, at, THREAD_ID)) return refusal(args);
  return undefined;
}

export type WrapperInvocation =
  | {
      readonly kind: "run";
      readonly realGh: string;
      readonly args: readonly string[];
    }
  | { readonly kind: "refuse"; readonly reason: string };

/** Parse `gh-wrapper <real gh> -- <gh arguments>`: the real `gh` is an
 * absolute path so the wrapper never finds itself on `PATH`. */
export function parseWrapperInvocation(
  argv: readonly string[],
): WrapperInvocation {
  if (argv[1] !== "--")
    return {
      kind: "refuse",
      reason:
        "usage: gh-wrapper <absolute path of the real gh> -- <gh arguments>",
    };
  const realGh = argv[0] ?? "";
  if (!realGh.startsWith("/"))
    return {
      kind: "refuse",
      reason: "the real gh must be named by an absolute path",
    };
  return { kind: "run", realGh, args: argv.slice(2) };
}

/** Run the wrapper for `argv` and return its exit status. */
export function ghWrapper(argv: readonly string[]): number {
  const parsed = parseWrapperInvocation(argv);
  if (parsed.kind === "refuse") {
    console.error(parsed.reason);
    return 2;
  }
  const problem = admissionProblem(parsed.args);
  if (problem !== undefined) {
    console.error(problem);
    return 1;
  }
  const result = spawnSync(parsed.realGh, [...parsed.args], {
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    console.error(`gh-wrapper could not run ${parsed.realGh}`);
    return 1;
  }
  return result.status ?? 1;
}
