// Scope: one work order from its checks to its answer. Nothing is started
// until the order, its places, its evidence and its tool are checked; what
// the agent leaves is proposed only when it is exactly what the order asked
// for and the dispatcher confirms the evidence still stands.
import { join } from "node:path";
import { agentEnv, MANAGED_MARK } from "./agent-env.ts";
import { type Agent, startAgent } from "./agent.ts";
import {
  ANTIGRAVITY_PERMISSION_RE,
  ANTIGRAVITY_PROFILE_ENV,
  createAntigravitySettingsFile,
  redactOAuthText,
} from "./antigravity.ts";
import { checkoutRules, verifyCheckout } from "./checkout.ts";
import { confirm } from "./confirm.ts";
import { gitMetadataDigest } from "./git-metadata.ts";
import { type GuardedAttempt, guardedAttempt } from "./guard.ts";
import { ORDER_KINDS } from "./orders.ts";
import { dyingWithHarness } from "./parent-death.ts";
import { prepare, type Prepared, type Session } from "./prepare.ts";
import { orderPrompt } from "./prompt.ts";
import { proposalOf } from "./proposal.ts";
import { type Order, readIncoming, replyBody } from "./protocol.ts";
import {
  EXIT,
  exitCodeOf,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { now, type Checkpoint, yieldInput } from "./time.ts";
import { TOOLS } from "./tools.ts";
import { verifyLaunch } from "./verify.ts";
import {
  type Broken,
  type Ending,
  LATE,
  pendingEnding,
  watch,
} from "./watch.ts";

function launch(
  order: Order,
  prepared: Prepared,
  { root, say }: Session,
  attempt: GuardedAttempt,
  settingsFile?: string,
): Agent {
  const { tool, workspace, outputDir } = prepared;
  const { model, effort, deadlineAtMs } = order.payload.execution;
  const spec = TOOLS[tool.id];
  const prompt = orderPrompt(order, {
    snapshot: join(root, order.payload.snapshot.snapshotRef),
    outputDir,
    pluginRoot: tool.pluginRoot,
    readOnly: spec.readOnly === true,
  });
  const remainingSec = Math.max(1, Math.ceil((deadlineAtMs - now()) / 1_000));
  const args = spec.order({
    model,
    effort,
    workspace,
    outputDir,
    pluginRoot: tool.pluginRoot,
    prompt: spec.promptOnStdin === false ? prompt : undefined,
    settingsFile,
    timeoutSeconds: remainingSec,
  });
  const tied = dyingWithHarness(tool.program, args);
  if (tied === undefined)
    say(
      "no /usr/bin/setpriv (util-linux), so the agent gets no parent-death signal; the attempt's guard alone ends it if the harness is killed",
    );
  const agent = startAgent({
    program: tied?.program ?? tool.program,
    args: tied?.args ?? args,
    cwd: workspace,
    env: agentEnv(process.env, tool.id),
    mark: attempt.mark,
    input: spec.promptOnStdin === false ? "" : prompt,
    redactStderr: tool.id === "antigravity" ? redactOAuthText : undefined,
    stderrWatch:
      tool.id === "antigravity" ? ANTIGRAVITY_PERMISSION_RE : undefined,
  });
  attempt.started(agent);
  return agent;
}

async function sendRefusal(
  order: Order,
  refusal: Refusal,
  session: Session,
): Promise<number> {
  session.say(`${refusal.code}: ${refusal.reason}`);
  const { workId, attempt } = order.payload;
  const body = replyBody(order.kind, "worker.refused", order.id, {
    workId,
    attempt,
    code: refusal.code,
    reason: refusal.reason,
  });
  const sent = body.ok
    ? await session.write("worker.refused", body.value)
    : body;
  if (!sent.ok) {
    session.say(`the refusal was not sent: ${sent.reason}`);
    return EXIT.defect;
  }
  return exitCodeOf(refusal.code);
}

/** What ends an attempt before its agent starts: its deadline or pending input. */
function prelaunchEnding(order: Order, session: Session): Ending | undefined {
  if (order.payload.execution.deadlineAtMs <= now()) return LATE;
  return pendingEnding(order, session);
}

/** The attempt's temporary settings file, when its tool takes one. */
function settingsFileOf(
  order: Order,
  prepared: Prepared,
  session: Session,
  { settingsDir }: GuardedAttempt,
): Outcome<string | undefined> {
  if (settingsDir === null) return ok(undefined);
  return createAntigravitySettingsFile(settingsDir, {
    workspace: prepared.workspace,
    outputDir: prepared.outputDir,
    snapshotPath: join(session.root, order.payload.snapshot.snapshotRef),
    pluginRoot: prepared.tool.pluginRoot,
    profileDir: process.env[ANTIGRAVITY_PROFILE_ENV] ?? "",
  });
}

/**
 * Puts the attempt on record, runs the configured agent and ends the attempt.
 * `confirm` revalidates what the scan captured after the last yield, and the
 * agent starts in the same turn, with no await in between. A throw leaves the
 * attempt on record, for the guard to settle once this process is gone.
 */
async function runWatchedAgent(
  order: Order,
  prepared: Prepared,
  session: Session,
  confirm: () => Ending | undefined,
): Promise<Awaited<ReturnType<typeof watch>>> {
  const guarded = guardedAttempt(
    session.attemptsDir,
    order.payload,
    prepared.tool.id === "antigravity",
    session.say,
  );
  if (!guarded.ok) return guarded;
  const attempt = guarded.value;
  const drift = confirm();
  if (drift !== undefined) {
    attempt.end();
    return drift;
  }
  const settings = settingsFileOf(order, prepared, session, attempt);
  if (!settings.ok) {
    attempt.end();
    return settings;
  }
  const agent = launch(order, prepared, session, attempt, settings.value);
  const end = await watch(agent, order, session);
  attempt.end(agent);
  return end;
}

/** What a read-only tool's run is compared with. */
interface WorkspaceBefore {
  /** The fingerprint of the git metadata, when the tool is read-only. */
  readonly metadata: string | undefined;
  /** The digest of what was accepted below the installed dependency directories. */
  readonly dependencies: string;
}

/** Ensures a read-only tool left the checked-out worktree untouched. */
async function verifyReadOnlyWorkspace(
  order: Order,
  prepared: Prepared,
  session: Session,
  checkpoint: Checkpoint,
  hadFailure: boolean,
  before: WorkspaceBefore,
): Promise<Ending | undefined> {
  if (TOOLS[prepared.tool.id].readOnly !== true || hadFailure) return undefined;
  const checked = await verifyCheckout(
    prepared.workspace,
    order,
    prepared.snapshot,
    checkoutRules(session.installed.record),
    checkpoint,
  );
  if (!("ok" in checked)) return checked;
  if (!checked.ok)
    return refuse(
      "effect-forbidden",
      `read-only ${prepared.tool.id} attempt modified the workspace (${checked.reason})`,
    );
  // A fresh scan accepts whatever an installed dependency directory holds, so
  // what it accepted is compared with what the run began with.
  if (checked.value.dependencies !== before.dependencies)
    return refuse(
      "effect-forbidden",
      `read-only ${prepared.tool.id} attempt modified the workspace (an installed dependency directory changed)`,
    );
  const metadataBefore = before.metadata;
  if (metadataBefore === undefined) return undefined;
  // The worktree scan skips `.git`: its files, refs, config and hooks, and
  // those of the repository it shares, are compared as a whole.
  const after = await gitMetadataDigest(prepared.workspace, checkpoint);
  if (!("ok" in after)) return after;
  if (!after.ok || after.value !== metadataBefore)
    return refuse(
      "effect-forbidden",
      `read-only ${prepared.tool.id} attempt modified the workspace (git metadata ${after.ok ? "changed" : "could not be verified"})`,
    );
  return undefined;
}

/** The finished reply for what the agent left, once the dispatcher confirms the evidence still stands. */
async function answerOf(
  order: Order,
  prepared: Prepared,
  session: Session,
  end: Extract<Awaited<ReturnType<typeof watch>>, { stdout: unknown }>,
  startedAtMs: number,
): Promise<{ readonly reply: string } | Ending> {
  const payload = proposalOf(order, prepared, end, startedAtMs);
  if (!payload.ok) return payload;
  const body = replyBody(
    order.kind,
    ORDER_KINDS[order.kind].reply,
    order.id,
    payload.value,
  );
  if (!body.ok) return body;
  const ending = await confirm(order, prepared, session);
  if (ending !== undefined) return ending;
  return order.payload.execution.deadlineAtMs <= now()
    ? LATE
    : { reply: body.value };
}

/** Does the work and returns the finished reply, or how the attempt ended without one. */
async function attemptOrder(
  order: Order,
  session: Session,
): Promise<{ readonly reply: string } | Ending> {
  const checkpoint: Checkpoint = () => prelaunchEnding(order, session);
  await yieldInput();
  const early = checkpoint();
  if (early !== undefined) return early;
  const prepared = await prepare(order, session, checkpoint);
  if (!("ok" in prepared) || !prepared.ok) return prepared;
  const afterPrepare = checkpoint();
  if (afterPrepare !== undefined) return afterPrepare;
  const verified = await verifyLaunch(
    order,
    prepared.value,
    session.installed,
    checkpoint,
  );
  if (!("ok" in verified) || !verified.ok) return verified;
  await yieldInput();
  const late = checkpoint();
  if (late !== undefined) return late;
  // A read-only tool's git metadata is fingerprinted before the handoff, so
  // that the run can be compared with it.
  const metadataBefore =
    TOOLS[prepared.value.tool.id].readOnly === true
      ? await gitMetadataDigest(prepared.value.workspace, checkpoint)
      : undefined;
  if (
    metadataBefore !== undefined &&
    !("ok" in metadataBefore && metadataBefore.ok)
  )
    return metadataBefore;
  const startedAtMs = now();
  const end = await runWatchedAgent(order, prepared.value, session, () =>
    verified.value.confirm(checkpoint),
  );
  if (!("stdout" in end)) return end;
  const workspaceEnding = await verifyReadOnlyWorkspace(
    order,
    prepared.value,
    session,
    checkpoint,
    end.failure !== undefined,
    {
      metadata:
        metadataBefore !== undefined && "ok" in metadataBefore
          ? metadataBefore.value
          : undefined,
      dependencies: verified.value.dependencies,
    },
  );
  if (workspaceEnding !== undefined) return workspaceEnding;
  return answerOf(order, prepared.value, session, end, startedAtMs);
}

/** Why this session takes no order at all. */
function sessionProblem(isManaged: boolean): Refusal | undefined {
  if (process.env[MANAGED_MARK] !== undefined)
    return refuse(
      "effect-forbidden",
      "a managed worker takes no work order of its own",
    );
  return isManaged
    ? undefined
    : refuse(
        "effect-forbidden",
        "a work order needs a managed handshake first",
      );
}

/** A matching cancel ends the attempt until the proposal is sent. */
function proposalEnding(
  order: Order,
  session: Session,
): { readonly exit: number } | Broken | undefined {
  const { inbox } = session;
  if (inbox.hasPartialFrame)
    return {
      broken: refuse(
        "invalid-request",
        "the proposal boundary has a partial input frame",
      ),
    };
  for (
    let arrival = inbox.take();
    arrival !== undefined;
    arrival = inbox.take()
  ) {
    if (arrival.on === "closed") continue;
    if (arrival.on === "stopped") return { exit: EXIT.ended };
    if (arrival.on === "refused") return { broken: arrival.refusal };
    const message = readIncoming(arrival.frame.body);
    if (
      message.ok &&
      message.value.kind === "worker.cancel" &&
      message.value.payload.workId === order.payload.workId &&
      message.value.payload.attempt === order.payload.attempt
    )
      return { exit: EXIT.ended };
    return {
      broken: refuse(
        "invalid-request",
        "an unexpected frame preceded the proposal",
      ),
    };
  }
  return undefined;
}

/** Runs one order and answers it; returns the exit code, or the broken input that ended it. */
export async function runOrder(
  order: Order,
  isManaged: boolean,
  session: Session,
): Promise<number | Broken> {
  const outcome =
    sessionProblem(isManaged) ?? (await attemptOrder(order, session));
  if ("exit" in outcome) return outcome.exit;
  if ("broken" in outcome) return outcome;
  if ("ok" in outcome) return sendRefusal(order, outcome, session);
  const ending = proposalEnding(order, session);
  if (ending !== undefined) return "exit" in ending ? ending.exit : ending;
  session.inbox.seal();
  const sent = await session.write(
    ORDER_KINDS[order.kind].reply,
    outcome.reply,
    order.payload.execution.deadlineAtMs,
  );
  return sent.ok ? EXIT.done : sendRefusal(order, sent, session);
}
