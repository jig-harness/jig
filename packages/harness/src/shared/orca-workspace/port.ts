/**
 * What opening an Orca workspace needs from its caller: where git and the
 * hooks run, how a hook is run, and how one Orca call is made. The Orca
 * workspace tool (tools/orca/) builds it from its two machines, this one and
 * a paired server's host over SSH; a caller with the clone on this machine
 * builds it from one local context.
 */
import type { TreeDrivers } from "../idle-holder.ts";
import type { HolderPolicy } from "./holder.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  type OrcaEnvelope,
  OrcaError,
  orcaErrorText,
  parseOrcaEnvelope,
} from "./envelope.ts";
import { HOOK_TIMEOUT_MS } from "./limits.ts";
import { budget, type Context, output, type RunResult } from "./runner.ts";

/**
 * Runs a worktree hook (`hook`, a path in `worktree`) through `ctx`, with the
 * hook's output in the log; throws when it fails. `groupFile`, where the
 * runner supervises a process group, records the group so a failed run's
 * leftovers can be ended.
 */
export type HookRunner = (
  ctx: Context,
  worktree: string,
  hook: string,
  groupFile?: string,
) => void;

export interface OpenPort {
  /** Runs git and the hooks where the clone is. */
  host: Context;
  /** Runs a hook through `host`. */
  runHook: HookRunner;
  /**
   * One Orca call with `args`, run with `--json`: the envelope it answered
   * with, error included, or a `no-envelope` failure when it answered none.
   * `what` names the call in messages.
   */
  orcaCall<T>(args: string[], what: string): OrcaAnswer<T>;
  /** Where Orca runs, for messages: "" for this machine, " on <server>" for a paired one. */
  where: string;
  /**
   * What keeps a tree driven (`shared/idle-holder.ts`), read on the machine
   * the clone is on. With it, a checkout Orca does not list that holds the
   * branch is detached when it is idle (`holder.ts`); without it, the open
   * refuses such a checkout.
   */
  drivers?: TreeDrivers;
  /** What the host lets an open detach beyond an idle holder (`holder.ts`); only an idle one when absent. */
  holders?: HolderPolicy;
}

/**
 * What one Orca call answered: the envelope, error included, or why there
 * was none: the command failed without one, or printed something else.
 */
export type OrcaAnswer<T> = Outcome<OrcaEnvelope<T>, "no-envelope">;

/**
 * The answer in one finished Orca call's output. An error envelope is the
 * answer whatever the exit; otherwise a failed exit, or output that holds
 * no envelope, is a `no-envelope` failure naming `what` and the output.
 */
export function orcaAnswer<T>(done: RunResult, what: string): OrcaAnswer<T> {
  const envelope = parseOrcaEnvelope<T>(done.stdout);
  if (envelope !== null && !envelope.ok) return ok(envelope);
  if (done.status !== 0)
    return failed(
      "no-envelope",
      `${what} failed (exit ${done.status}): ${output(done)}`,
    );
  if (envelope === null)
    return failed("no-envelope", `${what}: unreadable output: ${output(done)}`);
  return ok(envelope);
}

/** The result of an Orca call that must succeed. */
export function orcaResult<T>(port: OpenPort, args: string[], what: string): T {
  const answer = port.orcaCall<T>(args, what);
  if (!answer.ok) throw new OrcaError(answer.failure.reason);
  const envelope = answer.value;
  if (!envelope.ok)
    throw new OrcaError(`${what}: ${orcaErrorText(envelope.error)}`);
  if (envelope.result === undefined)
    throw new OrcaError(`${what}: empty result`);
  return envelope.result;
}

/**
 * Run a hook as one command in the worktree, through `ctx`, bounded by the
 * hook's limit, its output logged line by line. Nothing supervises what the
 * hook starts: a child that outlives the call is left to the machine it runs
 * on. A hook on this machine runs under `supervisedHook`
 * (`supervised-hook.ts`) instead; this one is for a host Jig cannot
 * supervise on, reached over SSH.
 */
export const boundedHook: HookRunner = (ctx, worktree, hook) => {
  const done = ctx.run([hook], {
    cwd: worktree,
    timeoutMs: budget(ctx, HOOK_TIMEOUT_MS),
  });
  for (const stream of [done.stdout, done.stderr])
    for (const line of stream.split("\n")) if (line !== "") ctx.log(line);
  if (done.status !== 0)
    throw new OrcaError(`${hook} failed (exit ${done.status})`);
};
