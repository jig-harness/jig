// Scope: what the arguments of a local run name. A workflow that acts on an
// existing pull request (`drive-pr`, `followup`) takes exactly one target in
// one of a few forms, which is parsed once into a repository and a number and
// handed to the tool as its canonical address, never as the person's text. A
// workflow that writes to the checkout (`do-item`) takes free text: an address
// or `owner/repo#N` in it must still name a proven repository, and a number on
// its own is the item, which must exist.
import { ok, type Outcome, refuse } from "../refusal.ts";
import { GITHUB } from "./github.ts";
import type { Remote } from "./remotes.ts";
import { argumentTargets } from "./targets.ts";
import { WORKFLOWS, type WorkflowName } from "./workflows.ts";

const SEGMENT = "[A-Za-z0-9._-]+";
const NUMBER = /^#?(\d{1,9})$/;
const SHORT = new RegExp(`^(${SEGMENT})/(${SEGMENT})#(\\d{1,9})$`);
const ADDRESS = new RegExp(
  `^https://github\\.com/(${SEGMENT})/(${SEGMENT})/pull/(\\d{1,9})$`,
);

/** The forms a pull request is named in, for the message that refuses another. */
const FORMS =
  "N, #N, owner/repo#N or https://github.com/owner/repo/pull/N, and the options of the workflow";

const refused = (problem: string) =>
  refuse("invalid-request", `${problem}; name one pull request as ${FORMS}`);

/** What the arguments come to: the arguments the tool is given, and the repositories to prove. */
export interface Named {
  readonly args: readonly string[];
  readonly targets: readonly Remote[];
}

/** The one repository a number on its own is about, or why there is none. */
function checkoutRepository(own: readonly Remote[]): Outcome<Remote> {
  const [only, ...others] = [
    ...new Map(
      own.map((remote) => [
        `${remote.host}/${remote.owner}/${remote.name}`.toLowerCase(),
        remote,
      ]),
    ).values(),
  ];
  return only !== undefined && others.length === 0
    ? ok({ host: only.host, owner: only.owner, name: only.name })
    : refuse(
        "invalid-request",
        "a number alone is about the checkout's repository, and this checkout has more than one; name it as owner/repo#N",
      );
}

/** The repository and number one target names. */
function parsed(
  text: string,
  own: readonly Remote[],
): Outcome<{ repository: Remote; pull: number }> {
  const number = NUMBER.exec(text);
  const repository = number === null ? undefined : checkoutRepository(own);
  if (repository !== undefined)
    return repository.ok
      ? ok({ repository: repository.value, pull: Number(number?.[1]) })
      : repository;
  const match = SHORT.exec(text) ?? ADDRESS.exec(text);
  return match === null
    ? refused(`${JSON.stringify(text)} is not one of them`)
    : ok({
        repository: {
          host: GITHUB,
          owner: match[1] ?? "",
          name: match[2] ?? "",
        },
        pull: Number(match[3]),
      });
}

/** The pull request a workflow acts on, from `args`. */
function pullTarget(
  workflow: WorkflowName,
  args: readonly string[],
  own: readonly Remote[],
): Outcome<Named> {
  const { flags } = WORKFLOWS[workflow];
  const options = args.filter((argument) => argument.startsWith("-"));
  const unknown = options.find((option) => !flags.includes(option));
  if (unknown !== undefined)
    return refused(
      `${JSON.stringify(unknown)} is not an option of ${workflow}`,
    );
  const [text, ...extra] = args.filter((argument) => !argument.startsWith("-"));
  if (text === undefined || extra.length > 0)
    return refused(`${workflow} takes exactly one pull request`);
  const target = parsed(text, own);
  if (!target.ok) return target;
  const { repository, pull } = target.value;
  return pull < 1
    ? refused("a pull request number starts at 1")
    : ok({
        args: [
          ...options,
          `https://${repository.host}/${repository.owner}/${repository.name}/pull/${pull}`,
        ],
        targets: [{ ...repository, pull }],
      });
}

/** The repositories free text names, and the item a number on its own is. */
function itemTargets(
  args: readonly string[],
  own: readonly Remote[],
  hosts: readonly string[],
): Outcome<Named> {
  const named = argumentTargets(args, hosts, [GITHUB]);
  if (!named.ok) return named;
  const numbers = args.flatMap((argument) => NUMBER.exec(argument)?.[1] ?? []);
  if (numbers.length === 0) return ok({ args, targets: named.value });
  const repository = checkoutRepository(own);
  return repository.ok
    ? ok({
        args,
        targets: [
          ...named.value,
          ...numbers.map((item) => ({
            ...repository.value,
            item: Number(item),
          })),
        ],
      })
    : repository;
}

/** What `args` name for `workflow`, in a checkout whose own repositories are `own`. */
export function namedBy(
  workflow: WorkflowName,
  args: readonly string[],
  own: readonly Remote[],
  hosts: readonly string[],
): Outcome<Named> {
  return WORKFLOWS[workflow].target === "pull"
    ? pullTarget(workflow, args, own)
    : itemTargets(args, own, hosts);
}
