// Scope: what the arguments of a local run name. A workflow that acts on an
// existing pull request (`drive-pr`, `followup`, `resolve-review-comments`)
// takes exactly one target in one of a few forms, which is parsed once into a
// repository and a number and handed to the tool as its canonical address or
// number, never as the person's text; one that takes the checkout's own pull
// request when none is named may go without. A workflow that starts from an
// item (`do-item`) takes free text: an address or `owner/repo#N` in it must
// still name a proven repository, and a number on its own is the item, which
// must exist. A workflow of the checkout (`review`, `fix-ci`, …) takes the
// skill's own arguments: the same addresses are proven, and so is the pull
// request `#N` or `--pr N` names; any other number is the skill's own, such as
// a run's.
import { ok, type Outcome, refuse } from "../refusal.ts";
import { GITHUB } from "./github.ts";
import type { Remote } from "./remotes.ts";
import { argumentTargets } from "./targets.ts";
import { type Workflow, WORKFLOWS, type WorkflowName } from "./workflows.ts";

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

const slugOf = ({ host, owner, name }: Remote): string =>
  `${host}/${owner}/${name}`.toLowerCase();

/** The one repository a number on its own is about, or why there is none. */
function checkoutRepository(own: readonly Remote[]): Outcome<Remote> {
  const [only, ...others] = [
    ...new Map(own.map((remote) => [slugOf(remote), remote])).values(),
  ];
  return only !== undefined && others.length === 0
    ? ok({ host: only.host, owner: only.owner, name: only.name })
    : refuse(
        "invalid-request",
        "a number alone is about the checkout's repository, and this workflow needs one repository, and this checkout has more than one",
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
  const { flags, least, pullAs = "address" }: Workflow = WORKFLOWS[workflow];
  const options = args.filter((argument) => argument.startsWith("-"));
  const unknown = options.find((option) => !flags.includes(option));
  if (unknown !== undefined)
    return refused(
      `${JSON.stringify(unknown)} is not an option of ${workflow}`,
    );
  const [text, ...extra] = args.filter((argument) => !argument.startsWith("-"));
  if (pullAs === "number") {
    const only = checkoutRepository(own);
    if (!only.ok) return only;
  }
  // The checkout's repositories are proven for every run; which of their pull requests it is, the skill finds.
  if (text === undefined && least === 0) return ok({ args, targets: [] });
  if (text === undefined || extra.length > 0)
    return refused(`${workflow} takes exactly one pull request`);
  const target = parsed(text, own);
  if (!target.ok) return target;
  const { repository, pull } = target.value;
  if (pull < 1) return refused("a pull request number starts at 1");
  if (
    pullAs === "number" &&
    !own.some((remote) => slugOf(remote) === slugOf(repository))
  )
    return refused(
      `${workflow} works in the checkout of the pull request's repository, and this is not one of ${repository.owner}/${repository.name}`,
    );
  return ok({
    args: [
      ...options,
      pullAs === "number"
        ? String(pull)
        : `https://${repository.host}/${repository.owner}/${repository.name}/pull/${pull}`,
    ],
    targets: [{ ...repository, pull }],
  });
}

/** The repositories free text names, and the item a number on its own is. */
function itemTargets(
  workflow: WorkflowName,
  args: readonly string[],
  own: readonly Remote[],
  hosts: readonly string[],
): Outcome<Named> {
  const named = argumentTargets(args, hosts, [GITHUB]);
  if (!named.ok) return named;
  const { counts = [] }: Workflow = WORKFLOWS[workflow];
  const numbers = args.flatMap((argument, at) =>
    counts.includes(args[at - 1] ?? "")
      ? []
      : (NUMBER.exec(argument)?.[1] ?? []),
  );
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

/** The pull requests of the checkout a workflow's own arguments name: `#N`, `--pr N` and `--pr=N`. */
const pullsIn = (args: readonly string[]): number[] =>
  args.flatMap((argument, at) => {
    const number =
      /^(?:#|--pr=#?)(\d{1,9})$/.exec(argument) ??
      (args[at - 1] === "--pr" ? NUMBER.exec(argument) : null);
    return number === null ? [] : [Number(number[1])];
  });

/** The repositories the skill's own arguments name, and the checkout's pull requests among them. */
function checkoutArguments(
  args: readonly string[],
  own: readonly Remote[],
  hosts: readonly string[],
): Outcome<Named> {
  const named = argumentTargets(args, hosts, [GITHUB], "paths");
  if (!named.ok) return named;
  const qualified = args.flatMap((argument) => {
    const match = SHORT.exec(argument) ?? ADDRESS.exec(argument);
    if (match === null) return [];
    return [
      {
        host: GITHUB,
        owner: match[1] ?? "",
        name: match[2] ?? "",
        pull: Number(match[3]),
      },
    ];
  });
  const targets = [...named.value, ...qualified];
  const pulls = pullsIn(args);
  if (pulls.length === 0) return ok({ args, targets });
  const repository = checkoutRepository(own);
  return repository.ok
    ? ok({
        args,
        targets: [
          ...targets,
          ...pulls.map((pull) => ({ ...repository.value, pull })),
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
  switch (WORKFLOWS[workflow].target) {
    case "pull":
      return pullTarget(workflow, args, own);
    case "item":
      return itemTargets(workflow, args, own, hosts);
    case "checkout":
      return checkoutArguments(args, own, hosts);
  }
}
