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
import { credentialEnvOf } from "../../plugin/dispatch/lib/credential-env.ts";
import { resolveCredential } from "../../plugin/dispatch/lib/provider-credential.ts";
import type { OutboundFailure } from "../../plugin/shared/outbound/failure.ts";
import { answerFailure, readHttp } from "../../plugin/shared/outbound/http.ts";
import { providerSystem } from "../../plugin/shared/outbound/provider-cost.ts";
import {
  attempt,
  type Failure,
  failed,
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
}

export interface JudgeDeps {
  /** The authority the run was prepared with, read from disk again at every call. */
  authority: () => Outcome<Authority, "denied" | "route-drift">;
  attempts: Attempts;
  policy: SanitizePolicy;
  /** Aborts when the run ends. */
  signal: AbortSignal;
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

/** The account's credential, from the reference the machine file names, within the session's time. */
async function credentialOf(authority: Authority): Promise<Step<string>> {
  const { machine, reference } = authority.credential;
  const settings = machine.credentials && {
    ...machine.credentials,
    credentialTimeoutMs: Math.min(
      machine.credentials.credentialTimeoutMs,
      authority.limits.judgeMs,
    ),
  };
  const resolved = await resolveCredential(
    settings,
    reference,
    credentialEnvOf(machine),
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
  if (deps.signal.aborted)
    return failed("cancelled", "the run ended before the request was made");
  const authority = deps.authority();
  if (!authority.ok) return authority;
  const { route, limits } = authority.value;
  const request = { ...session, route, outputTokens: limits.outputTokens };
  const body = judgeBody(request);
  if (!body.ok) return body;
  const worst = worstCharge(Buffer.byteLength(body.value), route, limits);
  if (!worst.ok) return worst;
  const credential = await credentialOf(authority.value);
  if (!credential.ok) return credential;
  return ok({
    body: body.value,
    request,
    route,
    limits,
    worstMicros: worst.value,
    credential: credential.value,
    until: began + limits.judgeMs,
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
  return performance.now() < ready.until
    ? null
    : failed(
        "timeout",
        "the session's time passed before the request was sent",
      );
}

/** What came back for a request. */
interface Received {
  /** The decoded body, whatever the status; `undefined` when none arrived whole or it was not JSON. */
  message: unknown;
  /** Why the exchange itself failed; `null` when the provider answered with success. */
  failure: Failure<IncompleteReason> | null;
  /** The transport's own word that nothing left this host. */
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
  signal: AbortSignal,
): IncompleteReason {
  if (failure.code === "unauthorized") return "denied";
  if (failure.code !== "unreachable") return "provider-failure";
  if (signal.aborted) return "cancelled";
  return failure.sent === true ? "timeout" : "provider-failure";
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

/** Post the request, once. */
async function send(ready: Ready, signal: AbortSignal): Promise<Received> {
  const { route, body } = ready;
  const destination = `the judge's provider ${route.provider}`;
  let message: unknown;
  const result = await readHttp<boolean>(
    {
      system: providerSystem(route.provider),
      operation: "JudgeRequest",
      url: route.url,
      destination,
      method: "POST",
      headers: headersOf(ready),
      body,
      timeoutMs: Math.max(1, Math.floor(ready.until - performance.now())),
      signal,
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
    return {
      message,
      unsent: result.unsent === true,
      failure: {
        code: exchangeReason(failure, signal),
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

/**
 * The usage an answer reports, where the approved price is the price of all
 * of it: the approved model's, at the standard tier, with nothing written to
 * or read from a cache the request did not ask for. `null` otherwise.
 */
function usageOf(message: unknown, model: string): Usage | null {
  if (!isRecord(message) || message.model !== model) return null;
  const usage = message.usage;
  if (!isRecord(usage)) return null;
  const cached =
    tokens(usage.cache_creation_input_tokens) !== 0 ||
    tokens(usage.cache_read_input_tokens) !== 0;
  if (cached || (usage.service_tier ?? "standard") !== "standard") return null;
  const { input_tokens: inputTokens, output_tokens: outputTokens } = usage;
  return typeof inputTokens === "number" && typeof outputTokens === "number"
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

/** Send what is ready under the reservation `launch`, settle it, and read the judge's report. */
async function exchange(
  launch: string,
  ready: Ready,
  session: JudgeSession,
  deps: JudgeDeps,
): Promise<Step<FrozenJudge>> {
  const received = await send(ready, deps.signal);
  if (received.unsent && received.failure !== null) {
    releaseAttempt(deps.attempts, launch, received.failure.code);
    return { ok: false, failure: received.failure };
  }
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
  const reserved = reserveJudge(deps.attempts, manifest, digest, {
    repository: manifest.repository,
    route,
    limits,
    worstMicros,
  });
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
  releaseAttempt(deps.attempts, launch, why.failure.code);
  return why;
}
