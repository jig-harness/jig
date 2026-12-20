/**
 * The dashboard's act route: a person's act, taken on the private socket
 * (`dashboard.socket`) when the machine file turns it on (`dashboard.acts`),
 * handed to `jig send`, which stays the only writer. Without the setting,
 * and on the TCP address whatever the setting, these paths do not exist.
 *
 * - `POST /act/plan` with `{address, verb, args}` runs
 *   `jig send --dry-run <address> <verb> <args…>` and answers its plan, the
 *   plan's digest (`sha256:<hex>`) and a single-use nonce, good for five
 *   minutes, for the tailnet login that asked. A dry run that exits non-zero
 *   answers its output and exit, and no nonce. An answer's plan also names
 *   the question it answers, as this server's line does (`act-question.ts`),
 *   or says why that line did not read.
 * - `POST /act/send` with `{nonce, digest}` consumes the nonce and, when
 *   the digest is the plan's, runs the same command without `--dry-run`,
 *   once, and answers its exit, its output and how to take it back. An
 *   answer that was sent names its question and its sender, and no receipt:
 *   whether the station acted on it is on the line, once it has.
 * - `GET /acts` answers the act log's newest lines (`dashboard-act-log.ts`).
 *
 * Every request needs a granted login (`dashboard-act-guard.ts`); a POST
 * also needs the dashboard's own origin and `Sec-Fetch-Site: same-origin`,
 * a JSON object body sent as `application/json`, within its size. `merge`
 * is refused: merging stays a person's act at the terminal. At most ten
 * plans and ten sends start a minute, and one act at a time runs per
 * target. Every send (a `started` line before it runs, then its end) and every refused POST is a line in the act log; a send runs only when its plan, run again, still has the confirmed digest.
 *
 * The body is checked in `dashboard-act-request.ts`; `jig send` is run, with
 * no shell and without the line's variables, by `dashboard-act-send.ts`.
 */
import { randomBytes } from "node:crypto";
import { parseAddress } from "../../shared/address.ts";
import { failed } from "../../shared/outcome.ts";
import { isoFromMs } from "../../shared/time.ts";
import {
  type ActLine,
  actLogPath,
  appendAct,
  readActs,
} from "./dashboard-act-log.ts";
import type {
  LineDecision,
  LineNeed,
  LineSnapshot,
} from "./dashboard-contract.ts";
import { durableQuestionId, optionVersionOf } from "./dashboard-inbox.ts";
import {
  findViewerScope,
  viewerAllowsRepo,
  type ViewerScope,
} from "./dashboard-viewer-scope.ts";
import { readLine } from "./line-store.ts";
import {
  askerOf,
  type Asker,
  crossSite,
  ungranted,
} from "./dashboard-act-guard.ts";
import {
  type ActRequest,
  type Admitted,
  actRequest,
  asked,
  jsonBody,
  type Refusal,
  refusal,
  refused,
} from "./dashboard-act-request.ts";
import {
  type ActRunner,
  JIG,
  planDigest,
  planRow,
  SEND_DEADLINE_MS,
  type SendRun,
  sendArgv,
  sendEnvironment,
  spawnSend,
  writesAsLogin,
} from "./dashboard-act-send.ts";
import { actQuestion, sentAnswer } from "./act-question.ts";
import type { Answer } from "./dashboard-contract.ts";
import type { ActAsked } from "./line-evidence-contract.ts";
import type {
  InboxActorMetadata,
  InboxReceiptStatus,
  InboxSubmissionStatus,
} from "./dashboard-relay-contract.ts";

/** The paths the act route answers. */
export const ACT_PATHS: ReadonlySet<string> = new Set([
  "/acts",
  "/act/plan",
  "/act/send",
]);

/** How long a plan's nonce may be sent. */
const NONCE_MS = 5 * 60_000;
/** The most plans, and separately the most sends, that start in a rolling minute. */
const ACTS_PER_MINUTE = 10;

/** The act route's answer: its status and the body the dashboard sends as JSON. */
export interface ActReply {
  status: number;
  body: Answer<unknown>;
}

/** What the act route is configured by: the listed logins and the front's address. */
export interface ActSettings {
  logins: readonly string[];
  front: string;
}

/** The act route's settings from the machine file; `null`, and no act route, when it does not turn acts on. */
export function actSettings(
  machine: {
    dashboardActs: { logins: string[] } | null;
    dashboardFront: string | null;
  } | null,
): ActSettings | null {
  const acts = machine?.dashboardActs;
  const front = machine?.dashboardFront;
  return acts == null || front == null ? null : { logins: acts.logins, front };
}

/** `logins` are lower-cased; `front`'s origin is the one an act comes from. */
export interface ActsOptions extends ActSettings {
  /** The state root the act log lives under. */
  root: string;
  now: () => number;
  /** Repository grants enforced on act targets and the act log, when configured. */
  viewerGrants?: readonly ViewerScope[];
  /** How `jig send` is run; a real child unless a check supplies its own. */
  run?: ActRunner;
  /** The `jig.ts` run as `jig send`; this plugin's own unless a check supplies a stand-in. */
  entry?: string;
  /** The environment `jig send`'s is made from; this process's unless a check supplies one. */
  environment?: () => Record<string, string | undefined>;
  deadlineMs?: number;
}

/** A plan whose nonce may still be sent. */
interface Issued {
  request: ActRequest;
  digest: string;
  login: string;
  forgeLogin: string | null;
  asked: ActAsked;
  issuedMs: number;
}

const failure = (status: number, code: string, reason: string): ActReply => ({
  status,
  body: { ok: false, failure: { code, reason } },
});

const success = (value: unknown): ActReply => ({
  status: 200,
  body: { ok: true, value },
});

/** A run of `jig send` that did not finish, as the route answers it. */
function failedRun(why: { code: string; reason: string }): ActReply {
  return failure(
    why.code === "act-timed-out" ? 504 : 502,
    why.code,
    why.reason,
  );
}

/** At most `limit` starts in any rolling minute. */
function minuteLimiter(limit: number, now: () => number): () => boolean {
  const starts: number[] = [];
  return () => {
    const since = now() - 60_000;
    while ((starts[0] ?? Number.POSITIVE_INFINITY) <= since) starts.shift();
    if (starts.length >= limit) return false;
    starts.push(now());
    return true;
  };
}

const busy = (target: string) =>
  refusal(
    409,
    "act-in-flight",
    `an act on ${target} is still running; wait for it to end`,
  );

const tooMany = (what: string) =>
  refusal(
    429,
    "act-rate-limited",
    `at most ${ACTS_PER_MINUTE} ${what} start a minute; wait and ask again`,
  );

type ScopeAccess =
  | { readonly scoped: false }
  | { readonly scoped: true; readonly scope: ViewerScope }
  | { readonly scoped: true; readonly refusal: Refusal };

function scopeAccess(
  grants: readonly ViewerScope[] | undefined,
  asker: Asker,
): ScopeAccess {
  if (grants === undefined) return { scoped: false };
  const scope =
    asker.login === null ? null : findViewerScope(grants, asker.login);
  return scope === null
    ? {
        scoped: true,
        refusal: refusal(
          403,
          "viewer-refused",
          `viewer ${asker.login ?? "(none)"} is not granted access to this dashboard`,
        ),
      }
    : { scoped: true, scope };
}

function needMatchesRequest(need: LineNeed, request: ActRequest): boolean {
  if (need.repo.toLowerCase() !== request.repo.toLowerCase()) return false;
  if (request.station === "drive" || request.station === "followup") {
    const pr = Number(request.key);
    return (
      (Number.isSafeInteger(pr) && need.pr === pr) ||
      need.target.trim().toLowerCase() === `pr #${request.key.toLowerCase()}`
    );
  }
  if (request.station === "pickup") {
    const key = request.key.toLowerCase();
    return [need.item, need.target].some(
      (item) => item?.replace(/^#/, "").toLowerCase() === key,
    );
  }
  return true;
}

interface DecisionIdentity {
  readonly decisionKey: string;
  readonly station: string;
  readonly questionId: string;
  readonly optionVersion: string;
}

function decisionIdentity(
  need: LineNeed,
  decision: LineDecision,
): DecisionIdentity {
  return {
    decisionKey: decision.key,
    station:
      decision.answer?.station ??
      (need.stage === "epic-accept" ? "pickup" : "drive"),
    questionId:
      decision.inbox?.questionId ??
      durableQuestionId({
        repo: need.repo,
        target: need.target,
        key: decision.key,
        ...(decision.digest === undefined ? {} : { digest: decision.digest }),
        ...(decision.parkedAt === undefined
          ? {}
          : { parkedAt: decision.parkedAt }),
      }),
    optionVersion: decision.inbox?.optionVersion ?? optionVersionOf(decision),
  };
}

/** Flags of `jig send` that take the next word as their value. */
const ANSWER_VALUE_FLAGS = new Set([
  "--choose",
  "--note",
  "--decision",
  "--decision-set",
  "--consumer",
  "--window",
  "--reset-at",
  "--reason",
  "--until-merged",
  "--until-closed",
  "--as",
]);

/** Flags of `answer` that take no value. */
const ANSWER_SWITCH_FLAGS = new Set(["--approve", "--all"]);

/** The decision key an `answer`'s arguments name, or `null` when they name none or cannot be read. */
function answerKeyOf(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals > 0) continue;
      if (ANSWER_SWITCH_FLAGS.has(arg)) continue;
      if (!ANSWER_VALUE_FLAGS.has(arg)) return null;
      if (equals < 0) i += 1;
      continue;
    }
    return arg;
  }
  return null;
}

function currentDecisionIdentities(
  line: LineSnapshot,
  request: ActRequest,
): DecisionIdentity[] {
  const identities: DecisionIdentity[] = [];
  for (const need of line.needs) {
    if (!needMatchesRequest(need, request)) continue;
    for (const decision of need.decisions)
      identities.push(decisionIdentity(need, decision));
  }
  return identities;
}

function sendStatusOf(
  exit: number | null,
  at: string,
  line: ActLine,
  sentRef: string | null,
): {
  actor: InboxActorMetadata;
  submission: InboxSubmissionStatus;
  receipt: InboxReceiptStatus;
} {
  const actor: InboxActorMetadata = {
    viewerLogin: line.tailnetLogin,
    forgeLogin: line.forgeLogin,
    device: line.device,
  };
  const state =
    exit === null ? "indeterminate" : exit === 0 ? "submitted" : "failed";
  const detail =
    exit === null
      ? "send did not finish; the remote effect is unknown, reconcile before retrying"
      : exit === 0
        ? "submitted; awaiting station receipt on next tick"
        : "send exited non-zero; no station receipt expected";
  return {
    actor,
    submission: {
      state,
      at,
      optionVersion: line.optionVersion ?? null,
      actor,
      reference: sentRef,
      detail: null,
    },
    receipt: {
      state: "awaiting-receipt",
      at: null,
      outcome: null,
      actor: null,
      detail,
    },
  };
}

/** The route's state: the plans whose nonces may be sent, the targets an act runs on, the limits. */
class ActRoute {
  private readonly origin: string;
  private readonly logPath: string;
  private readonly planAllowed: () => boolean;
  private readonly sendAllowed: () => boolean;
  private readonly issued = new Map<string, Issued>();
  private readonly running = new Set<string>();

  private readonly options: ActsOptions;

  constructor(options: ActsOptions) {
    this.options = options;
    this.origin = new URL(options.front).origin;
    this.logPath = actLogPath(options.root);
    this.planAllowed = minuteLimiter(ACTS_PER_MINUTE, options.now);
    this.sendAllowed = minuteLimiter(ACTS_PER_MINUTE, options.now);
  }

  answer(request: Request, path: string): Promise<ActReply> | ActReply {
    if (path === "/acts" && request.method === "GET") return this.list(request);
    if (path !== "/acts" && request.method === "POST")
      return path === "/act/plan" ? this.plan(request) : this.send(request);
    return failure(
      405,
      "not-allowed",
      path === "/acts"
        ? "the act log is read with GET"
        : "an act is sent with POST",
    );
  }

  private blank(act: ActLine["act"], asker: Asker): ActLine {
    return {
      at: isoFromMs(this.options.now()),
      act,
      outcome: "refused",
      tailnetLogin: asker.login,
      device: asker.device,
      forgeLogin: null,
      verb: null,
      address: null,
      args: null,
      digest: null,
      exit: null,
      undo: null,
    };
  }

  /** Log the refusal, then answer it; a refusal that does not log is still refused, and the failure printed. */
  private refuse(line: ActLine, why: Refusal): ActReply {
    const wrote = appendAct(this.logPath, {
      ...line,
      outcome: "refused",
      code: why.code,
      reason: why.reason,
    });
    if (!wrote.ok)
      console.error(
        `jig dispatch dashboard: a refused act was not logged: ${wrote.failure.reason}`,
      );
    return failure(why.status, why.code, why.reason);
  }

  private scopeOf(asker: Asker): ScopeAccess {
    return scopeAccess(this.options.viewerGrants, asker);
  }

  private scopeRefusal(asker: Asker, repo: string): Refusal | null {
    const access = this.scopeOf(asker);
    if (!access.scoped) return null;
    if ("refusal" in access) return access.refusal;
    return viewerAllowsRepo(access.scope, repo)
      ? null
      : refusal(
          403,
          "repository-refused",
          `this viewer's grant does not cover ${repo}`,
        );
  }

  private verifyDecision(request: ActRequest): Refusal | null {
    if (request.questionId === undefined && request.optionVersion === undefined)
      return null;
    const line = readLine(this.options.root);
    if (!line.ok)
      return refusal(
        503,
        "line-unreadable",
        `the current decision cannot be read to verify the act: ${line.failure.reason}`,
      );
    if (line.value === null)
      return refusal(
        409,
        "question-refused",
        "no current decision is held on the line for this work; plan the act again",
      );
    const identities = currentDecisionIdentities(line.value, request);
    const answerKey =
      request.verb === "answer" ? answerKeyOf(request.args) : null;
    if (request.verb === "answer" && answerKey === null)
      return refusal(
        403,
        "question-refused",
        "the answer names no decision key to match the confirmed question; answer the decision by its key, or plan the act again",
      );
    const matching = identities.filter(
      (id) =>
        id.station === request.station &&
        (request.verb !== "answer" || id.decisionKey === answerKey),
    );
    if (
      request.questionId !== undefined &&
      !matching.some((id) => id.questionId === request.questionId)
    )
      return refusal(
        403,
        "question-refused",
        "the questionId does not match the current decision key and station being answered; plan the act again",
      );
    if (
      request.optionVersion !== undefined &&
      !matching.some(
        (id) =>
          id.optionVersion === request.optionVersion &&
          (request.questionId === undefined ||
            id.questionId === request.questionId),
      )
    )
      return refusal(
        403,
        "option-version-refused",
        "the optionVersion does not match the current decision key and station being answered; plan the act again",
      );
    return null;
  }

  /** The checks every POST passes before its own: origin, grant, body. */
  private async admit(
    request: Request,
    asker: Asker,
  ): Promise<Admitted<Record<string, unknown>>> {
    const cross = crossSite(request, this.origin);
    if (cross !== null) return refused(403, "origin-refused", cross);
    const grant = ungranted(asker, this.options.logins);
    if (grant !== null) return refused(403, "login-refused", grant);
    const access = this.scopeOf(asker);
    if (access.scoped && "refusal" in access)
      return { ok: false, refusal: access.refusal };
    return jsonBody(request);
  }

  /** Why an act on `target` may not start now; `null` when it may, and the start is counted. */
  private blocked(target: string, allowed: () => boolean, what: string) {
    if (this.running.has(target)) return busy(target);
    return allowed() ? null : tooMany(what);
  }

  /** Run `request` once, holding its target meanwhile. */
  private async runOnce(request: ActRequest, dryRun: boolean) {
    const { run = spawnSend, entry = JIG } = this.options;
    const environment = this.options.environment?.() ?? process.env;
    this.running.add(request.target);
    try {
      return await run(
        sendArgv(entry, request, dryRun),
        sendEnvironment(environment),
        this.options.deadlineMs ?? SEND_DEADLINE_MS,
      );
    } finally {
      this.running.delete(request.target);
    }
  }

  private async plan(request: Request): Promise<ActReply> {
    const asker = askerOf(request);
    const line = this.blank("plan", asker);
    const body = await this.admit(request, asker);
    if (!body.ok) return this.refuse(line, body.refusal);
    const described = { ...line, ...asked(body.value) };
    const act = actRequest(body.value);
    if (!act.ok) return this.refuse(described, act.refusal);
    const scoped = this.scopeRefusal(asker, act.value.repo);
    if (scoped !== null) return this.refuse(described, scoped);
    const verified = this.verifyDecision(act.value);
    if (verified !== null) return this.refuse(described, verified);
    const why = this.blocked(act.value.target, this.planAllowed, "plans");
    if (why !== null) return this.refuse(described, why);
    const ran = await this.runOnce(act.value, true);
    return ran.ok
      ? this.planned(act.value, asker, ran.value)
      : failedRun(ran.failure);
  }

  /** A dry run's answer: its plan, and, when it would send, the plan's digest and a nonce for it. */
  private planned(act: ActRequest, asker: Asker, ran: SendRun): ActReply {
    const { exit, stdout, stderr } = ran;
    if (exit !== 0) return success({ plan: stdout, output: stderr, exit });
    const now = this.options.now();
    for (const [nonce, held] of this.issued)
      if (now - held.issuedMs >= NONCE_MS) this.issued.delete(nonce);
    const nonce = randomBytes(32).toString("base64url");
    const digest = planDigest(stdout);
    const question = actQuestion(this.options.root, act);
    const forgeLogin = writesAsLogin(stdout);
    const actor: InboxActorMetadata = {
      viewerLogin: asker.login,
      forgeLogin,
      device: asker.device,
    };
    const submission: InboxSubmissionStatus = {
      state: "pending",
      at: isoFromMs(now),
      optionVersion: act.optionVersion ?? null,
      actor,
      reference: null,
      detail: null,
    };
    const receipt: InboxReceiptStatus = {
      state: "awaiting-receipt",
      at: null,
      outcome: null,
      actor: null,
      detail: null,
    };
    this.issued.set(nonce, {
      request: act,
      digest,
      login: String(asker.login).toLowerCase(),
      forgeLogin,
      asked: question,
      issuedMs: now,
    });
    return success({
      plan: stdout,
      output: stderr,
      digest,
      nonce,
      exit,
      ...question,
      ...(act.questionId === undefined ? {} : { questionId: act.questionId }),
      ...(act.optionVersion === undefined
        ? {}
        : { optionVersion: act.optionVersion }),
      ...(act.receiver === undefined ? {} : { receiver: act.receiver }),
      actor,
      submission,
      receipt,
    });
  }

  private async send(request: Request): Promise<ActReply> {
    const asker = askerOf(request);
    const line = this.blank("send", asker);
    const body = await this.admit(request, asker);
    if (!body.ok) return this.refuse(line, body.refusal);
    const { nonce, digest, questionId, optionVersion } = body.value;
    const held = typeof nonce === "string" ? this.issued.get(nonce) : undefined;
    const described = sendLine(line, held, digest);
    if (!this.sendAllowed()) return this.refuse(described, tooMany("sends"));
    const spent = this.spend(
      nonce,
      held,
      asker,
      digest,
      questionId,
      optionVersion,
    );
    if (!spent.ok) return this.refuse(described, spent.refusal);
    const permitted = this.scopeRefusal(asker, spent.value.repo);
    if (permitted !== null) return this.refuse(described, permitted);
    const verified = this.verifyDecision(spent.value);
    if (verified !== null) return this.refuse(described, verified);
    const begun = appendAct(this.logPath, {
      ...described,
      at: isoFromMs(this.options.now()),
      outcome: "started",
    });
    if (!begun.ok)
      return this.refuse(
        described,
        refusal(
          500,
          begun.failure.code,
          `nothing was sent: the act log cannot be written (${begun.failure.reason})`,
        ),
      );
    const ran = await this.runConfirmed(
      spent.value,
      held?.digest ?? "",
      held?.asked ?? {},
    );
    if (!ran.ok && ran.failure.code === "plan-changed")
      return this.refuse(
        described,
        refusal(409, ran.failure.code, ran.failure.reason),
      );
    return this.sent(described, ran);
  }

  /** Plan `request` again and, only when the plan and its question are still the confirmed ones, send it; the target is held throughout. */
  private async runConfirmed(
    request: ActRequest,
    digest: string,
    expected: ActAsked,
  ): Promise<Awaited<ReturnType<ActRunner>>> {
    const { run = spawnSend, entry = JIG } = this.options;
    const environment = sendEnvironment(
      this.options.environment?.() ?? process.env,
    );
    const deadline = this.options.deadlineMs ?? SEND_DEADLINE_MS;
    this.running.add(request.target);
    try {
      const again = await run(
        sendArgv(entry, request, true),
        environment,
        deadline,
      );
      if (!again.ok) return again;
      if (again.value.exit !== 0 || planDigest(again.value.stdout) !== digest)
        return failed(
          "plan-changed",
          "the plan changed since it was confirmed (its target or the forge login moved); plan the act again",
        );
      const asked = actQuestion(this.options.root, request);
      if (!sameAsked(asked, expected))
        return failed(
          "plan-changed",
          "the question this act answers changed since it was confirmed; plan the act again",
        );
      return await run(sendArgv(entry, request, false), environment, deadline);
    } finally {
      this.running.delete(request.target);
    }
  }

  /** Spend the nonce, whatever follows; the plan it was issued for when it may be sent. */
  private spend(
    nonce: unknown,
    held: Issued | undefined,
    asker: Asker,
    digest: unknown,
    questionId?: unknown,
    optionVersion?: unknown,
  ): Admitted<ActRequest> {
    if (held === undefined || this.options.now() - held.issuedMs >= NONCE_MS)
      return refused(
        403,
        "nonce-refused",
        "the nonce is unknown, used or expired; plan the act again",
      );
    this.issued.delete(nonce as string);
    if (held.login !== String(asker.login).toLowerCase())
      return refused(
        403,
        "nonce-refused",
        "the nonce was issued to another login; plan the act again",
      );
    if (digest !== held.digest)
      return refused(
        403,
        "digest-refused",
        "the digest is not the plan's this nonce was issued for; read the plan again",
      );
    const plannedQ = held.request.questionId;
    const plannedV = held.request.optionVersion;
    if (plannedQ !== undefined || plannedV !== undefined) {
      if (questionId !== plannedQ)
        return refused(
          403,
          "question-refused",
          "the questionId does not match the confirmed plan; plan the act again",
        );
      if (optionVersion !== plannedV)
        return refused(
          403,
          "option-version-refused",
          "the optionVersion does not match the confirmed plan; plan the act again",
        );
    }
    const target = held.request.target;
    return this.running.has(target)
      ? { ok: false, refusal: busy(target) }
      : { ok: true, value: held.request };
  }

  /** Log the send, then answer it; a send whose line does not log is answered with that failure. */
  private sent(line: ActLine, ran: Awaited<ReturnType<ActRunner>>): ActReply {
    const exit = ran.ok ? ran.value.exit : null;
    const undo = ran.ok ? planRow(ran.value.stdout, "undo") : null;
    const ended = { ...line, at: isoFromMs(this.options.now()) };
    const sentRef = ran.ok ? planRow(ran.value.stdout, "sent") : null;
    const status = sendStatusOf(exit, ended.at, ended, sentRef);
    const wrote = appendAct(this.logPath, {
      ...ended,
      outcome: exit === 0 ? "sent" : "failed",
      exit,
      undo,
      ...(sentRef === null ? {} : { sentUrl: sentRef }),
      submissionState: status.submission.state,
      receiptState: status.receipt.state,
      ...(ran.ok ? {} : { code: ran.failure.code, reason: ran.failure.reason }),
    });
    if (!wrote.ok) {
      console.error(
        `jig dispatch dashboard: an act was not logged: ${wrote.failure.reason}`,
      );
      const how = exit === null ? "it did not finish" : `exit ${exit}`;
      return failure(
        500,
        wrote.failure.code,
        `jig send ran (${how}), and the act log could not be written: ${wrote.failure.reason}`,
      );
    }
    if (!ran.ok) return failedRun(ran.failure);
    const output = [ran.value.stdout, ran.value.stderr]
      .filter((t) => t !== "")
      .join("\n");
    return success({
      exit,
      output,
      undo,
      ...askedOf(ended),
      ...sentAnswer(ended, ran.value),
      ...(line.questionId === undefined ? {} : { questionId: line.questionId }),
      ...(line.optionVersion === undefined
        ? {}
        : { optionVersion: line.optionVersion }),
      ...(line.receiver === undefined ? {} : { receiver: line.receiver }),
      ...status,
    });
  }

  private list(request: Request): ActReply {
    const asker = askerOf(request);
    const grant = ungranted(asker, this.options.logins);
    if (grant !== null) return failure(403, "login-refused", grant);
    const access = this.scopeOf(asker);
    if (access.scoped && "refusal" in access)
      return failure(
        access.refusal.status,
        access.refusal.code,
        access.refusal.reason,
      );
    const read = readActs(this.logPath);
    if (read.ok) {
      if (!access.scoped) return success(read.value);
      const scope = access.scope;
      const acts = read.value.acts.filter((line) => {
        if (line.address === null) return false;
        const parsed = parseAddress(line.address);
        return (
          parsed.ok &&
          parsed.value.repo !== null &&
          viewerAllowsRepo(scope, parsed.value.repo)
        );
      });
      return success({ ...read.value, acts });
    }
    console.error(
      `jig dispatch dashboard: ${read.failure.reason}`,
      read.failure.cause ?? "",
    );
    return failure(503, read.failure.code, read.failure.reason);
  }
}

/** Whether two readings of what an act answers name the same question and framing. */
function sameAsked(a: ActAsked, b: ActAsked): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The question a log line names, or why it names none. */
function askedOf(line: ActLine): ActAsked {
  return {
    ...(line.question === undefined ? {} : { question: line.question }),
    ...(line.questionUnread === undefined
      ? {}
      : { questionUnread: line.questionUnread }),
  };
}

/** A send's log line: what the nonce's plan asked, or the digest sent when the nonce names none. */
function sendLine(
  line: ActLine,
  held: Issued | undefined,
  digest: unknown,
): ActLine {
  if (held === undefined)
    return { ...line, digest: typeof digest === "string" ? digest : null };
  const { verb, address, args, questionId, optionVersion, receiver } =
    held.request;
  return {
    ...line,
    verb,
    address,
    args,
    forgeLogin: held.forgeLogin,
    digest: held.digest,
    ...held.asked,
    ...(questionId === undefined ? {} : { questionId }),
    ...(optionVersion === undefined ? {} : { optionVersion }),
    ...(receiver === undefined ? {} : { receiver }),
  };
}

/** Answer the act route's paths; `path` is one of `ACT_PATHS`. */
export function actRoute(
  options: ActsOptions,
): (request: Request, path: string) => Promise<ActReply> {
  const route = new ActRoute(options);
  return async (request, path) => route.answer(request, path);
}
