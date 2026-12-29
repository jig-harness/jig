/**
 * Start existing items for the line.
 *
 *     tracker.ts start <issue-key> ... --to <identity|factory> [--no-wait]
 *     tracker.ts start --stdin --to <identity|factory> [--no-wait]
 *
 * Prints an array of per-item results. Exit 0 when all items started, 3 on
 * refusals, or the tracker's exit class for a failed request. In a batch,
 * rate limits take precedence, then the first failed call, then refusals.
 */
import { parseArgs } from "node:util";
import { readMachineFile, type MachineFile } from "../machine-file/config.ts";
import {
  isMapping,
  OVERLAY_RELPATH,
} from "../../../../../plugin/shared/config-layers.ts";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import { EXIT_OF_CLASS } from "../../../../../plugin/shared/outbound/failure.ts";
import {
  defaultBranchConfig,
  readFileAtCommit,
} from "../../../../../plugin/shared/repo-command.ts";
import { UsageError } from "../../../../../plugin/shared/pickup/cli.ts";
import { trackerConfigFromBranch } from "../../../../../plugin/shared/tracker/config.ts";
import { startSection } from "../tracker/pickup-section.ts";
import { openTracker } from "../tracker/index.ts";
import {
  homeRepo,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import { issueKeysOf } from "../../../../../plugin/shared/tracker/keys.ts";
import {
  TrackerRequestError,
  type CanonicalState,
} from "../../../../../plugin/shared/tracker/port.ts";
import {
  startDeadlineMs,
  type StartResult,
  type StartTracker,
} from "../tracker/start-for-line.ts";
import { startWithClaimLock } from "../tracker/start-with-claim-lock.ts";
import { trustedPolicyRemote } from "./policy-remote.ts";

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        to: { type: "string" },
        stdin: { type: "boolean" },
        "no-wait": { type: "boolean" },
      },
    });
  } catch (error) {
    throw new UsageError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

function resolveTarget(
  target: string,
  factory: string | null,
  adapter: string,
  people: NonNullable<MachineFile["serve"]>,
): string {
  const lower = target.toLowerCase();
  if (lower === "factory") {
    if (factory !== null) return factory;
    throw new TrackerRequestError(
      "refused",
      "dispatch.identity is unset on the default branch",
    );
  }
  if (factory?.toLowerCase() === lower) return factory;
  const identities = people.flatMap(({ tracker }) =>
    Object.entries(tracker)
      .filter(([kind]) => kind === adapter)
      .map(([, identity]) => identity),
  );
  const served = identities.find(
    (identity) => identity.toLowerCase() === lower,
  );
  if (served !== undefined) return served;
  throw new TrackerRequestError(
    "refused",
    `${target} is neither the repository's factory identity nor an identity this host serves on ${adapter}`,
  );
}

function startExit(results: readonly StartResult[]): number {
  const rate = results.find((result) => result.failure === "rate-limited");
  if (rate !== undefined) {
    console.error(
      `RATE-LIMITED until ${rate.until ?? "unknown"}: ${rate.reason}`,
    );
    return EXIT_OF_CLASS["rate-limited"];
  }
  const firstFailure = results.find((result) => result.outcome === "failed");
  if (firstFailure !== undefined) {
    const { issue, reason, sent, failure } = firstFailure;
    console.error(
      `${issue}: ${failure ?? "ERROR"}: ${reason}${sent === true ? " (the request may have been applied)" : ""}`,
    );
    return failure === undefined ? 1 : EXIT_OF_CLASS[failure];
  }
  return results.some((result) => result.outcome === "refused") ? 3 : 0;
}

/** Start the requested keys in order, preserving each outcome even when another key is refused. */
async function startItems(
  keys: readonly string[],
  identity: string,
  states: readonly CanonicalState[],
  factory: boolean,
  wait: boolean,
  open: (signal: AbortSignal) => ReturnType<typeof openTracker>,
  quietMs: number,
): Promise<StartResult[]> {
  const results: StartResult[] = [];
  let user: Awaited<ReturnType<StartTracker["user"]>> | undefined;
  for (const key of keys) {
    const deadline = AbortSignal.timeout(startDeadlineMs(wait, quietMs));
    const tracker = open(deadline);
    results.push(
      await startWithClaimLock(tracker, key, identity, {
        states,
        factory,
        wait,
        signal: deadline,
        resolveUser: async (target, signal) => {
          if (user !== undefined) return user;
          // Do not poison the rest of a batch with a lookup bound to an
          // earlier item's deadline. Only cache a user the tracker returned.
          user = await tracker.user(target, signal);
          return user;
        },
      }),
    );
  }
  return results;
}

/** The command line `start` takes: its target, keys and whether it waits. */
export async function readArguments(
  argv: string[],
  stdin: () => Promise<string>,
) {
  const { positionals, values } = parse(argv);
  const target = values.to?.trim();
  if (!target) throw new UsageError("start requires --to <identity|factory>");
  if (values.stdin === true && positionals.length > 0)
    throw new UsageError(
      "give start item keys on the command line or use --stdin",
    );
  const supplied =
    values.stdin === true
      ? (await stdin()).split(/\s+/).filter(Boolean)
      : positionals;
  if (supplied.length === 0)
    throw new UsageError("start requires at least one item key");
  return { target, supplied, wait: values["no-wait"] !== true };
}

/**
 * The dispatch section `start` hands items over by, from the default branch
 * even where work merges into another base. `start` only works when it names
 * the identity and the states the dispatcher looks for, and the dispatcher
 * reads both from the default branch. It moves to a base together with that
 * read, never before it.
 */
async function startConfig(root: string) {
  const remote = await trustedPolicyRemote(root);
  if (!remote.ok)
    throw new TrackerRequestError("refused", remote.failure.reason);
  const { name, url } = remote.value;
  if (url === null)
    throw new TrackerRequestError(
      "refused",
      "the default branch cannot be fetched without a policy remote",
    );
  const read = await defaultBranchConfig(root, { fresh: true, remote: name });
  if (!read.ok) throw new TrackerRequestError("refused", read.failure.reason);
  const config = read.value.config ?? {};
  if (!isMapping(config))
    throw new TrackerRequestError(
      "refused",
      "the default branch's Jig configuration must be a mapping",
    );
  const branchText = await readFileAtCommit(
    root,
    read.value.commit,
    OVERLAY_RELPATH,
  );
  if (!branchText.ok)
    throw new TrackerRequestError("refused", branchText.failure.reason);
  const tracker = trackerConfigFromBranch(root, branchText.value);
  const section = startSection(config, tracker);
  if (!section.ok)
    throw new TrackerRequestError("refused", section.failure.reason);
  if (tracker.adapter === "github" && tracker.github.repository === null)
    tracker.github.repository = slug(homeRepo(null, () => url));
  return { section: section.value, tracker };
}

function normalizeKeys(
  supplied: string[],
  keyForm: ReturnType<typeof issueKeysOf>,
): string[] {
  const keys = new Set<string>();
  for (const raw of supplied) {
    const key = keyForm?.normalize(raw) ?? null;
    if (key === null)
      throw new UsageError(
        `'${raw}' is not an item key of the configured tracker`,
      );
    keys.add(key);
  }
  return [...keys];
}

function targetIdentity(
  target: string,
  factory: string | null,
  adapter: string,
): string {
  const machine = readMachineFile();
  const needsServed =
    target.toLowerCase() !== "factory" &&
    target.toLowerCase() !== factory?.toLowerCase();
  if (needsServed && !machine.ok)
    throw new TrackerRequestError("refused", machine.failure.reason);
  return resolveTarget(
    target,
    factory,
    adapter,
    machine.ok ? (machine.value?.serve ?? []) : [],
  );
}

export async function runStart(
  argv: string[],
  stdin: () => Promise<string>,
): Promise<StartResult[]> {
  const { target, supplied, wait } = await readArguments(argv, stdin);
  const root = consumerRoot();
  const { section, tracker } = await startConfig(root);
  const keys = normalizeKeys(supplied, issueKeysOf(tracker));
  const identity = targetIdentity(target, section.identity, tracker.adapter);
  const open = (signal?: AbortSignal) => openTracker(tracker, root, signal);
  return await startItems(
    keys,
    identity,
    section.states as readonly CanonicalState[],
    identity === section.identity,
    wait,
    open,
    open().creationQuietMs ?? 0,
  );
}

export async function startCommand(
  argv: string[],
  stdin: () => Promise<string>,
): Promise<number> {
  const results = await runStart(argv, stdin);
  console.log(JSON.stringify(results));
  return startExit(results);
}
