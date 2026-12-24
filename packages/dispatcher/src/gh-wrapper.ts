// Scope: the admission check of the credential wrapper a host may name as its
// `gh` (packages/hub/README.md § A credential wrapper for the host's gh). It
// admits only the GitHub API reads the host builds in gh-calls.ts and refuses
// every other argument vector with "limited to configured GitHub reads". It
// starts no `gh` itself: the wrapper script replaces itself with the real `gh`
// (`exec`) once the check passes, so the process the host bounds and kills is
// the one that talks to GitHub. Its admission rules are written out separately
// from the call table so a test can catch a call shape the wrapper would
// refuse.
import { ROUND_THREADS_QUERY } from "./gh-calls.ts";

/** The text every refusal carries, so a refusal from the wrapper is told from
 * one GitHub sent. */
export const WRAPPER_LIMIT = "limited to configured GitHub reads";

const REPO = "[A-Za-z0-9._-]+/[A-Za-z0-9._-]+";
const ID = "[1-9][0-9]*";
const path = (pattern: string) => new RegExp(`^repos/${REPO}/${pattern}$`);

const ISSUE = path(`issues/${ID}`);
const ISSUE_FIELDS = path(`issues/${ID}/issue-field-values\\?per_page=100`);
const COMMENTS = path(
  `issues/${ID}/comments\\?per_page=[1-9][0-9]*&page=[1-9][0-9]*`,
);
const FILED_ISSUES = path(
  "issues\\?state=all&sort=created&direction=desc&per_page=100&since=[^&\\s]+",
);
const PULL = path(`pulls/${ID}`);
const JOB_LOG = path(`actions/jobs/${ID}/logs`);
const JOB = path(`actions/jobs/${ID}`);
const ATTEMPT_JOBS = path(
  `actions/runs/${ID}/attempts/${ID}/jobs\\?per_page=100`,
);
const CHECK_RUN = path(`check-runs/${ID}`);

/** Each admitted REST read: the `gh api` flags in their only order, bound to
 * the paths they may precede. A flag or path outside its own row is refused. */
const REST_READS: readonly {
  readonly flags: readonly string[];
  readonly paths: readonly RegExp[];
}[] = [
  { flags: ["--method", "GET"], paths: [ISSUE, ISSUE_FIELDS, PULL] },
  {
    flags: ["--include", "--method", "GET"],
    paths: [ISSUE, PULL, COMMENTS, FILED_ISSUES],
  },
  { flags: ["--allow-escape-sequences"], paths: [JOB_LOG] },
  { flags: [], paths: [JOB_LOG, ATTEMPT_JOBS, JOB, CHECK_RUN] },
  { flags: ["--paginate", "--slurp"], paths: [ATTEMPT_JOBS] },
];

const THREAD_ID = /^ids\[\]=[^\s]+$/;

const refusal = (args: readonly string[]): string =>
  `gh-wrapper refused \`gh ${args.join(" ")}\`: ${WRAPPER_LIMIT}`;

/** `undefined` when the wrapper admits `args` (the words after `gh`), else
 * the refusal it answers with. */
export function admissionProblem(args: readonly string[]): string | undefined {
  if (args[0] !== "api") return refusal(args);
  if (args[1] === "graphql") return graphqlProblem(args.slice(2), args);
  const path = args.at(-1) ?? "";
  const admitted = REST_READS.some(
    ({ flags, paths }) =>
      args.length === 2 + flags.length &&
      flags.every((flag, at) => args[1 + at] === flag) &&
      paths.some((pattern) => pattern.test(path)),
  );
  return admitted ? undefined : refusal(args);
}

/** GraphQL only with the round's own read-only document and its thread ids. */
function graphqlProblem(
  rest: readonly string[],
  args: readonly string[],
): string | undefined {
  if (rest.length < 4 || rest.length % 2 !== 0) return refusal(args);
  if (rest[0] !== "-f" || rest[1] !== `query=${ROUND_THREADS_QUERY}`)
    return refusal(args);
  for (let at = 2; at < rest.length; at += 2)
    if (rest[at] !== "-f" || !THREAD_ID.test(rest[at + 1] ?? ""))
      return refusal(args);
  return undefined;
}

/** `gh-wrapper -- <gh arguments>`: exit 0 when the wrapper admits the
 * arguments, else print the refusal and exit 1 (2 for a malformed call). */
export function ghWrapper(argv: readonly string[]): number {
  if (argv[0] !== "--") {
    console.error("usage: gh-wrapper -- <gh arguments>");
    return 2;
  }
  const problem = admissionProblem(argv.slice(1));
  if (problem === undefined) return 0;
  console.error(problem);
  return 1;
}
