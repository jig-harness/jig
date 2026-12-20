/**
 * One judge session: a single request without tools, to the one approved
 * model, sent at most once
 * ([ADR-0021](../../docs/adr/ADR-0021-outbound-calls-are-governed.md),
 * [ADR-0032](../../docs/adr/ADR-0032-procedure-permissions.md)).
 *
 * The order is the guarantee. The host's authority is read, the credential is
 * resolved, the request's worst case is reserved, and then comes the last
 * look: the authority again, from disk, and the exact text about to leave.
 * Only then is the attempt committed as `sending`, and only then does it
 * leave. Until that commit every refusal gives the reservation back and no
 * byte has left this host.
 *
 * The session ends at its own limit or at the run's deadline, whichever comes
 * first. Both are instants on the monotonic clock and are read again at the
 * moment of the send: a wait for a database lock stops every timer, so a
 * signal alone would let a request leave late.
 *
 * After it, whatever comes back is charged: at the usage the answer reports,
 * or, with none that can be priced, as the whole reservation, held until the
 * provider's usage is known. There is no second try and no other model. The
 * transport (`readHttp`) adds the deadline, the failure classes, the
 * provider's own request to wait and the request's ledger row.
 *
 * The model that answers must be the approved one, spelled exactly as it was
 * approved. A provider that answers under a dated name for an alias counts as
 * another model: approve the name it answers with.
 *
 * The credential goes into the request's header and nowhere else. It is
 * resolved before the last look, so a request that happens to carry it is
 * refused there.
 */
import { isRecord } from "../../lib/record.ts";
import { credentialEnvOf } from "../../packages/harness/src/shared/machine-file/credential-env.ts";
import { resolveCredential } from "../../packages/harness/src/shared/machine-file/provider-credential.ts";
import type { OutboundFailure } from "../../plugin/shared/outbound/failure.ts";
import {
  answerFailure,
  readHttp,
} from "../../packages/harness/src/shared/outbound/http.ts";
import { providerSystem } from "../../packages/harness/src/shared/outbound/provider-cost.ts";
import {
  attempt,
  type Failure,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import type { CaseSnapshot, IncompleteReason, StagedFile } from "./contract.ts";
import type { Authority, JudgeRoute, Limits } from "./grants.ts";
import {
  bodyRefusal,
  judgeBody,
  type JudgeRequest,
  type Refusal,
} from "./prompt.ts";
import {
  type FrozenCheck,
  type FrozenJudge,
  parseJudgeResponse,
} from "./responses.ts";
import type { SanitizePolicy } from "./sanitize.ts";
import {
  type Attempts,
  type BeginCode,
  markSending,
  recordOutcome,
  releaseAttempt,
  reserveJudge,
  settleJudge,
  type Usage,
  worstCharge,
} from "./spend.ts";

/** What one session judges. */
export interface JudgeSession {
  instructions: StagedFile;
  snapshot: CaseSnapshot;
  check: FrozenCheck;
  /** The digest the attempt is stored under, when it binds more than the snapshot. */
  attempt?: string;
  /** The selection that makes this attempt distinct from another run of the same case. */
  selection?: string;
}

export interface JudgeDeps {
  /** The authority the run was prepared with, read from disk again at every call. */
  authority: () => Outcome<Authority, "denied" | "route-drift">;
  attempts: Attempts;
  policy: SanitizePolicy;
  /** Aborts when the run ends. */
  signal: AbortSignal;
  /** When the run's time is up, by `performance.now()`. */
  deadline: number;
}

/** The version of the protocol the request and the answer are read in. */
const PROTOCOL_VERSION = "2026-10-21";

/** The most of an answer that is read. */
const LONGEST_ANSWER = 256 * 1024;

/** Why an attempt that was not admitted leaves its case incomplete: one that is busy, or cannot be recorded, has no limit that holds. */
export function beginReason(code: BeginCode): IncompleteReason {
  return code === "already-attempted" ? code : "unaffordable";
}

type Step<T> = Outcome<T, IncompleteReason>;

/** Why nothing may be sent any more in a session that ends at `until`; `null` while it may. */
function tooLate(until: number, deps: JudgeDeps): Refusal | null {
  const now = performance.now();
  if (deps.signal.aborted || now >= deps.deadline)
    return failed("cancelled", "the run ended before the request was made");
  return now < until
    ? null
    : failed(
        "timeout",
        "the session's time passed before the request was sent",
      );
}

/**
 * The account's credential, from the reference the machine file names, by
 * `until`, whose remaining time bounds the command exactly, and an abort of
 * the session stops it.
 */
async function credentialOf(
  authority: Authority,
  until: number,
  signal: AbortSignal,
): Promise<Step<string>> {
  const { machine, reference } = authority.credential;
  const settings = machine.credentials && {
    ...machine.credentials,
    credentialTimeoutMs: Math.min(
      machine.credentials.credentialTimeoutMs,
      until - performance.now(),
    ),
  };
  const resolved = await resolveCredential(
    settings,
    reference,
    credentialEnvOf(machine),
    undefined,
    signal,
  );
  return resolved.ok
    ? resolved
    : failed(
        "provider-failure",
        `the account's credential was not resolved: ${resolved.failure.reason}`,
      );
}

/** What is about to leave, and what it is held to. */
interface Ready {
  body: string;
  request: JudgeRequest;
  route: JudgeRoute;
  limits: Limits;
  worstMicros: number;
  credential: string;
  /** When the session's time is up, by `performance.now()`. */
  until: number;
}

/** Everything that can be settled before money is held: the authority, the request and its worst case, the credential. */
async function makeReady(
  session: JudgeSession,
  deps: JudgeDeps,
): Promise<Step<Ready>> {
  const began = performance.now();
  const late = tooLate(deps.deadline, deps);
  if (late !== null) return late;
  const authority = deps.authority();
  if (!authority.ok) return authority;
  const { route, limits } = authority.value;
  const request = { ...session, route, outputTokens: limits.outputTokens };
  const body = judgeBody(request);
  if (!body.ok) return body;
  const worst = worstCharge(Buffer.byteLength(body.value), route, limits);
  if (!worst.ok) return worst;
  const until = Math.min(began + limits.judgeMs, deps.deadline);
  // The work above takes time, and a command once started runs to its bound.
  const overdue = tooLate(until, deps);
  if (overdue !== null) return overdue;
  const credential = await credentialOf(authority.value, until, deps.signal);
  if (!credential.ok) return tooLate(until, deps) ?? credential;
  return ok({
    body: body.value,
    request,
    route,
    limits,
    worstMicros: worst.value,
    credential: credential.value,
    until,
  });
}

/** The last look before a request leaves, with its reservation already held; `null` when it may leave. */
function lastLook(ready: Ready, deps: JudgeDeps): Refusal | null {
  const authority = deps.authority();
  if (!authority.ok) return authority;
  const refusal = bodyRefusal(ready.body, ready.request, deps.policy);
  if (refusal !== null) return refusal;
  const { route, limits } = authority.value;
  const worst = worstCharge(Buffer.byteLength(ready.body), route, limits);
  if (!worst.ok) return worst;
  if (worst.value > ready.worstMicros)
    return failed("unaffordable", "the reservation does not cover the request");
  return tooLate(ready.until, deps);
}

/** What came back for a request. */
interface Received {
  /** The decoded body, whatever the status; `undefined` when none arrived whole or it was not JSON. */
  message: unknown;
  /** Why the exchange itself failed; `null` when the provider answered with success. */
  failure: Failure<IncompleteReason> | null;
  /** Whether the request never reached the platform's `fetch`, so nothing left this host. */
  unsent: boolean;
}

/** The answer's text, read to its end; `null` when it is longer than is read. What breaks the reading off is thrown to the transport, which classes it. */
async function boundedText(response: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > LONGEST_ANSWER) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function decoded(text: string | null): unknown {
  const value = attempt("not-json", "the answer", (): unknown =>
    JSON.parse(text ?? ""),
  );
  return value.ok ? value.value : undefined;
}

/** Why a failed exchange leaves the case incomplete. A refused credential is a denial: every later request would meet it too. */
function exchangeReason(
  failure: OutboundFailure,
  until: number,
  { signal, deadline }: JudgeDeps,
): IncompleteReason {
  if (failure.code === "unauthorized") return "denied";
  if (failure.code !== "unreachable") return "provider-failure";
  if (signal.aborted) return "cancelled";
  if (failure.sent !== true) return "provider-failure";
  return until === deadline ? "cancelled" : "timeout";
}

function headersOf({ route, credential }: Ready): Record<string, string> {
  return {
    "content-type": "application/json",
    "anthropic-version": PROTOCOL_VERSION,
    ...(route.scheme === "api-key"
      ? { "x-api-key": credential }
      : { authorization: `Bearer ${credential}` }),
  };
}

/** Why the request may not leave at this moment: admission may have waited since the last look, so the authority is read once more, and the clock after it. */
function sendRefusal({ until }: Ready, deps: JudgeDeps): Refusal | null {
  const authority = deps.authority();
  return authority.ok ? tooLate(until, deps) : authority;
}

/** The platform's `fetch`, refused once the request may not leave. `onLeave` is called as it leaves, `onRefused` when it does not. */
function guardedFetch(
  ready: Ready,
  deps: JudgeDeps,
  onLeave: () => void,
  onRefused: (refusal: Refusal) => void,
): typeof fetch {
  const timely = async (...asked: Parameters<typeof fetch>) => {
    const refusal = sendRefusal(ready, deps);
    if (refusal !== null) {
      onRefused(refusal);
      throw new JigError(refusal.failure.code, refusal.failure.reason);
    }
    onLeave();
    return fetch(...asked);
  };
  return Object.assign(timely, { preconnect: fetch.preconnect });
}

/** Post the request, once. */
async function send(ready: Ready, deps: JudgeDeps): Promise<Received> {
  const { route, body, until } = ready;
  const destination = `the judge's provider ${route.provider}`;
  let message: unknown;
  let left = false;
  let refused: Refusal | null = null;
  const result = await readHttp<boolean>(
    {
      system: providerSystem(route.provider),
      operation: "JudgeRequest",
      url: route.url,
      destination,
      method: "POST",
      headers: headersOf(ready),
      body,
      timeoutMs: Math.max(1, Math.floor(until - performance.now())),
      signal: deps.signal,
      fetchImpl: guardedFetch(
        ready,
        deps,
        () => {
          left = true;
        },
        (refusal) => {
          refused = refusal;
        },
      ),
    },
    route.identity,
    async (response, tookMs) => {
      const text = await boundedText(response);
      message = decoded(text);
      const failure = answerFailure({ destination }, response, tookMs);
      return failure === null ? ok(text !== null) : { ok: false, failure };
    },
  );
  if (!result.ok) {
    const { failure } = result;
    // Assigned in a callback, which narrowing does not see.
    const stopped = refused as Refusal | null;
    const late = left ? null : (stopped ?? tooLate(until, deps));
    return {
      message,
      unsent: !left,
      failure: late?.failure ?? {
        code: exchangeReason(failure, until, deps),
        reason: failure.reason,
      },
    };
  }
  return {
    message,
    unsent: false,
    failure: result.value
      ? null
      : {
          code: "too-large",
          reason: `${destination} answered with more than ${LONGEST_ANSWER / 1024} KiB`,
        },
  };
}

/** A number of tokens an answer gives; a field it leaves out is none. */
const tokens = (value: unknown): unknown => value ?? 0;

/** Where an answer may say the model ran for the approved price to be its price: where the request pinned it, or nowhere named. */
const PRICED_PLACES: ReadonlySet<unknown> = new Set([
  undefined,
  null,
  "global",
  "not_available",
]);

/** Whether the approved price is the price of all that `usage` reports: at the standard tier and in the pinned place, with nothing written to or read from a cache the request did not ask for. */
function atApprovedPrice(usage: Record<string, unknown>): boolean {
  return (
    tokens(usage.cache_creation_input_tokens) === 0 &&
    tokens(usage.cache_read_input_tokens) === 0 &&
    (usage.service_tier ?? "standard") === "standard" &&
    PRICED_PLACES.has(usage.inference_geo)
  );
}

/** Whether `value` can be a number of tokens. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The usage an answer reports, where it is the approved model's and at the approved price; `null` otherwise. */
function usageOf(message: unknown, model: string): Usage | null {
  if (!isRecord(message) || message.model !== model) return null;
  const usage = message.usage;
  if (!isRecord(usage) || !atApprovedPrice(usage)) return null;
  const { input_tokens: inputTokens, output_tokens: outputTokens } = usage;
  return isCount(inputTokens) && isCount(outputTokens)
    ? { inputTokens, outputTokens }
    : null;
}

const REASONING: ReadonlySet<unknown> = new Set([
  "thinking",
  "redacted_thinking",
]);

/** The answer's text blocks, joined; `null` when it holds a block that is neither text nor reasoning. */
function textOf(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts = content.map((block: unknown) => {
    if (!isRecord(block)) return null;
    if (block.type === "text" && typeof block.text === "string")
      return block.text;
    return REASONING.has(block.type) ? "" : null;
  });
  return parts.includes(null) ? null : parts.join("");
}

/** The text a successful exchange brought, when the approved model gave it, whole and within its limits. */
function judgedText(
  { message, failure }: Received,
  usage: Usage | null,
  ready: Ready,
): Step<string> {
  if (failure !== null) return failed(failure.code, failure.reason);
  if (!isRecord(message))
    return failed("provider-failure", "the answer is not a JSON object");
  if (message.model !== ready.route.model)
    return failed(
      "route-drift",
      "the answer does not come from the approved model",
    );
  if (usage === null)
    return failed(
      "provider-failure",
      "the answer reports no usage the approved price covers",
    );
  if (
    usage.inputTokens > Buffer.byteLength(ready.body) ||
    usage.outputTokens > ready.limits.outputTokens
  )
    return failed(
      "unaffordable",
      "the answer used more tokens than the request allowed, so no worst case holds",
    );
  if (message.stop_reason !== "end_turn")
    return message.stop_reason === "max_tokens"
      ? failed("too-large", "the answer was cut at the output limit")
      : failed("provider-failure", "the judge did not finish its turn");
  const text = textOf(message.content);
  return text === null
    ? failed(
        "malformed-response",
        "the answer holds a block that is neither text nor reasoning",
      )
    : ok(text);
}

/** End the attempt of a request that never left, for `failure`. One that cannot be ended would keep every later attempt from beginning, so that becomes the reason, and the run ends with it. */
function notSent(
  attempts: Attempts,
  launch: string,
  failure: Failure<IncompleteReason>,
): Refusal {
  return releaseAttempt(attempts, launch, failure.code)
    ? { ok: false, failure }
    : failed(
        "unaffordable",
        `nothing was sent (${failure.code}: ${failure.reason}), and the attempt could not be ended, so no later one can begin`,
        failure,
      );
}

/** Send what is ready under the reservation `launch`, settle it, and read the judge's report. */
async function exchange(
  launch: string,
  ready: Ready,
  session: JudgeSession,
  deps: JudgeDeps,
): Promise<Step<FrozenJudge>> {
  const received = await send(ready, deps);
  if (received.unsent && received.failure !== null)
    return notSent(deps.attempts, launch, received.failure);
  const usage = usageOf(received.message, ready.route.model);
  settleJudge(deps.attempts, launch, usage);
  const text = judgedText(received, usage, ready);
  const { manifest } = session.snapshot;
  return recordOutcome(
    deps.attempts,
    launch,
    text.ok
      ? parseJudgeResponse(text.value, manifest, session.check, deps.policy)
      : text,
  );
}

/** Ask the judge about one case, once. The store keeps what that cost. */
export async function runJudge(
  session: JudgeSession,
  deps: JudgeDeps,
): Promise<Step<FrozenJudge>> {
  const ready = await makeReady(session, deps);
  if (!ready.ok) return ready;
  const { route, limits, worstMicros } = ready.value;
  const { manifest, digest } = session.snapshot;
  const reserved = reserveJudge(
    deps.attempts,
    manifest,
    session.attempt ?? digest,
    {
      repository: manifest.repository,
      route,
      limits,
      worstMicros,
    },
    session.selection,
  );
  if (!reserved.ok)
    return failed(beginReason(reserved.failure.code), reserved.failure.reason);
  const launch = reserved.value;
  const refusal = lastLook(ready.value, deps);
  if (refusal === null && markSending(deps.attempts, launch))
    return exchange(launch, ready.value, session, deps);
  const why =
    refusal ??
    failed(
      "unaffordable",
      "the send could not be recorded first, so nothing was sent",
    );
  return notSent(deps.attempts, launch, why.failure);
}
