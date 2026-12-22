// Scope: outbound-only Slack Socket Mode WebSocket adapter for OP-EXT-02
// (ADR-0022). Opens an outbound WebSocket via `apps.connections.open` and never
// binds a listening socket. Parses verified interactive block actions and `/jig`
// slash commands, delegates every decision to `SlackActionBridge`, sends the
// Socket Mode acknowledgement, and posts private responses via `response_url`.
import { isJsonObject } from "@jig/protocol/bindings/cli";
import type { SlackActionBridge } from "../../core/chat/bridge.ts";
import type {
  SlackActionPayload,
  SlackInteractionEnvelope,
  SlackInteractionResponder,
} from "../../core/chat/bridge-types.ts";
import { type Outcome, failed, ok } from "../../core/outcome.ts";
import { LOOPBACK_HOSTS, SLACK_HOOK_HOSTS } from "./slack-hosts.ts";

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export interface SlackSocketModeOptions {
  /** Slack App-Level Token (`xapp-...`) with `connections:write`. */
  readonly appToken: string;
  readonly bridge: SlackActionBridge;
  /** Slack Web API base URL (defaults to `https://slack.com/api`). */
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** Allow `http://` / `ws://` on loopback hosts for local fake-Slack tests only. */
  readonly allowLoopbackHttp?: boolean;
  /** First pause before a reconnect attempt; doubles per attempt up to 30s (default 1s). */
  readonly reconnectDelayMs?: number;
  /** Attempts without a lasting connection before the client reports `reconnect-exhausted` (default 6). */
  readonly maxReconnectAttempts?: number;
  /** Time allowed for the WebSocket handshake (default 10s). */
  readonly handshakeTimeoutMs?: number;
  /** Cadence for retrying acknowledged pending interaction recovery (default 5s). */
  readonly recoveryIntervalMs?: number;
  /** Cadence for bounded settled-row retention pruning (default 1h). */
  readonly retentionIntervalMs?: number;
  readonly onDiagnostic?: (event: {
    readonly phase:
      | "connect"
      | "envelope"
      | "reply"
      | "disconnect"
      | "recovery"
      | "retention";
    readonly code: string;
  }) => void;
}

export type SlackSocketModeTerminalReason =
  | "reconnect-exhausted"
  | "unauthorized";

export type SlackSocketModeStatus =
  | { readonly state: "connected" }
  | { readonly state: "reconnecting"; readonly attempts: number }
  | {
      readonly state: "failed";
      readonly reason: SlackSocketModeTerminalReason;
    }
  | { readonly state: "stopped" };

export type SlackSocketModeClosed =
  | { readonly state: "stopped" }
  | {
      readonly state: "failed";
      readonly reason: SlackSocketModeTerminalReason;
    };

export interface SlackSocketModeHandle {
  /** Current connection lifecycle state, including terminal failure once reconnects end. */
  status(): SlackSocketModeStatus;
  /** Resolves once when the client stops cleanly or enters a terminal failure state. */
  readonly closed: Promise<SlackSocketModeClosed>;
  stop(): Promise<void>;
}

export type SlackSocketModeErrorCode =
  | "invalid-config"
  | "unauthorized"
  | "dependency-unavailable";

const DEFAULT_SLACK_API = "https://slack.com/api";
const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 5_000;
const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1_000;

function safeErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
      return code;
    }
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) {
      return error.name;
    }
  }
  return "unexpected-error";
}

/** Slack's own domains: the app token and the socket upgrade go nowhere else. */
function isSlackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ["slack.com", "slack-gov.com"].some(
    (root) => host === root || host.endsWith(`.${root}`),
  );
}

function allowedUrl(
  raw: string,
  kind: "http" | "ws",
  allowLoopbackHttp: boolean,
): string | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  const secureProtocol = kind === "http" ? "https:" : "wss:";
  if (parsed.protocol === secureProtocol) {
    return isSlackHost(parsed.hostname) ? parsed.toString() : null;
  }
  const loopbackProtocol = kind === "http" ? "http:" : "ws:";
  if (
    allowLoopbackHttp &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    parsed.protocol === loopbackProtocol
  ) {
    return parsed.toString();
  }
  return null;
}

/** Pin Slack interaction `response_url` to Slack's response hosts (or loopback in tests). */
function allowedResponseUrl(
  raw: string,
  allowLoopbackHttp: boolean,
): string | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.protocol === "https:" && SLACK_HOOK_HOSTS.has(parsed.hostname)) {
    return parsed.toString();
  }
  if (
    allowLoopbackHttp &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    LOOPBACK_HOSTS.has(parsed.hostname)
  ) {
    return parsed.toString();
  }
  return null;
}

function parseActionJson(raw: unknown): SlackActionPayload | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const parsed = parseJson(raw);
  if (!isJsonObject(parsed) || typeof parsed.kind !== "string") return null;
  if (
    parsed.kind === "work.retry" ||
    parsed.kind === "work.hold" ||
    parsed.kind === "work.release" ||
    parsed.kind === "work.stop" ||
    parsed.kind === "decision.answer"
  ) {
    return parsed as unknown as SlackActionPayload;
  }
  return null;
}

const STOP_STAGES = new Set(["pickup", "drive", "followup", "steward"]);

function parsePositiveRevision(raw: string | undefined): number | null {
  const rev = Number(raw);
  return Number.isSafeInteger(rev) && rev >= 1 ? rev : null;
}

/** The word that names a hold or an attempt. No reason starts like this. */
const HOLD_NAME = /^(?:hold|refused|question):\S+$/;
const ATTEMPT_NAME = /^attempt:([1-9]\d{0,14})$/;

const attemptNamed = (word: string | undefined): number | undefined => {
  const number = ATTEMPT_NAME.exec(word ?? "")?.[1];
  return number === undefined ? undefined : Number(number);
};

function parseRetryVerb(
  repoId: string,
  workId: string,
  rawRev: string | undefined,
  rest: readonly string[],
): SlackActionPayload | null {
  const expectedEvidenceRevision = parsePositiveRevision(rawRev);
  if (expectedEvidenceRevision === null) return null;
  const attempt = attemptNamed(rest[0]);
  const reason = rest.slice(attempt === undefined ? 0 : 1).join(" ");
  return {
    kind: "work.retry",
    repoId,
    workId,
    expectedEvidenceRevision,
    ...(attempt === undefined ? {} : { attempt }),
    ...(reason === "" ? {} : { reason }),
  };
}

function parseReleaseVerb(
  repoId: string,
  workId: string,
  rawRev: string | undefined,
  rest: readonly string[],
): SlackActionPayload | null {
  const expectedEvidenceRevision = parsePositiveRevision(rawRev);
  if (expectedEvidenceRevision === null) return null;
  const [first] = rest;
  const holdId = first && HOLD_NAME.test(first) ? first : undefined;
  const reason = rest.slice(holdId === undefined ? 0 : 1).join(" ");
  return {
    kind: "work.release",
    repoId,
    workId,
    expectedEvidenceRevision,
    ...(holdId === undefined ? {} : { holdId }),
    ...(reason === "" ? {} : { reason }),
  };
}

function parseHoldVerb(
  repoId: string,
  workId: string,
  rawRev: string | undefined,
  rest: readonly string[],
): SlackActionPayload | null {
  const expectedEvidenceRevision = parsePositiveRevision(rawRev);
  const reason = rest.join(" ").trim();
  if (expectedEvidenceRevision === null || reason === "") return null;
  return {
    kind: "work.hold",
    repoId,
    workId,
    expectedEvidenceRevision,
    reason,
  };
}

function parseStopVerb(
  repoId: string,
  workId: string,
  scope: string | undefined,
  rest: readonly string[],
): SlackActionPayload | null {
  const attempt = attemptNamed(scope);
  if (scope === "attempt" || scope === "drive" || attempt !== undefined) {
    const reason = rest.join(" ").trim();
    return reason === ""
      ? null
      : {
          kind: "work.stop",
          repoId,
          workId,
          scope: scope === "drive" ? "drive" : "attempt",
          ...(attempt === undefined ? {} : { attempt }),
          reason,
        };
  }
  if (scope !== "stage") return null;
  const [stage, ...reasonParts] = rest;
  const reason = reasonParts.join(" ").trim();
  if (stage === undefined || !STOP_STAGES.has(stage) || reason === "") {
    return null;
  }
  return {
    kind: "work.stop",
    repoId,
    workId,
    scope: "stage",
    stage: stage as "pickup" | "drive" | "followup" | "steward",
    reason,
  };
}

/**
 * Parse a `/jig <verb> <repoId> <workId> <revision> [reason...]` slash command.
 * Example: `/jig hold sample/widgets work-42 7 freeze`
 *
 * A release names one hold and a retry one attempt before the reason, and the
 * stop of an attempt names it in the place of the revision:
 * `/jig release sample/widgets work-42 7 hold:3f9a1c0b77de`,
 * `/jig retry sample/widgets work-42 7 attempt:3`,
 * `/jig stop sample/widgets work-42 attempt:3 wrong branch`.
 * Without the name the Hub changes nothing and lists what there is to name.
 */
export function parseSlashCommandAction(
  text: string,
): SlackActionPayload | null {
  const [verb, repoId, workId, fourth, ...rest] = text
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (verb === undefined || repoId === undefined || workId === undefined) {
    return null;
  }
  if (verb === "retry") {
    return parseRetryVerb(repoId, workId, fourth, rest);
  }
  if (verb === "release") {
    return parseReleaseVerb(repoId, workId, fourth, rest);
  }
  if (verb === "hold") return parseHoldVerb(repoId, workId, fourth, rest);
  if (verb === "stop") return parseStopVerb(repoId, workId, fourth, rest);
  return null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): Record<string, V> {
  return value === undefined ? {} : { [key]: value };
}

function actorFromSlackUser(
  user: Record<string, unknown>,
  teamId: string,
): SlackInteractionEnvelope["actor"] | null {
  const chatUserId = nonEmptyString(user.id);
  if (chatUserId === undefined) return null;
  return {
    chatUserId,
    userTeamId: nonEmptyString(user.team_id) ?? teamId,
    ...optionalField(
      "isRestricted",
      typeof user.is_restricted === "boolean" ? user.is_restricted : undefined,
    ),
    ...optionalField(
      "isUltraRestricted",
      typeof user.is_ultra_restricted === "boolean"
        ? user.is_ultra_restricted
        : undefined,
    ),
    ...optionalField(
      "isBot",
      typeof user.is_bot === "boolean" ? user.is_bot : undefined,
    ),
  };
}

function parseInteractiveEnvelope(
  envelopeId: string,
  payload: Record<string, unknown>,
): SlackInteractionEnvelope | null {
  const team = isJsonObject(payload.team) ? payload.team : undefined;
  const user = isJsonObject(payload.user) ? payload.user : undefined;
  const firstAction =
    Array.isArray(payload.actions) && isJsonObject(payload.actions[0])
      ? payload.actions[0]
      : undefined;
  const appId = nonEmptyString(payload.api_app_id);
  const teamId = nonEmptyString(team?.id);
  const action = parseActionJson(firstAction?.value);
  if (
    appId === undefined ||
    teamId === undefined ||
    user === undefined ||
    action === null
  ) {
    return null;
  }
  const actor = actorFromSlackUser(user, teamId);
  if (actor === null) return null;
  const enterprise = isJsonObject(payload.enterprise)
    ? payload.enterprise
    : undefined;
  const channel = isJsonObject(payload.channel) ? payload.channel : undefined;
  const interactionId =
    nonEmptyString(payload.trigger_id) ??
    nonEmptyString(firstAction?.action_ts) ??
    envelopeId;
  return {
    envelopeId,
    interactionId,
    appId,
    teamId,
    enterpriseId: nonEmptyString(enterprise?.id) ?? null,
    ...optionalField("channelId", nonEmptyString(channel?.id)),
    ...optionalField("responseUrl", nonEmptyString(payload.response_url)),
    actor,
    action,
  };
}

function parseSlashEnvelope(
  envelopeId: string,
  payload: Record<string, unknown>,
): SlackInteractionEnvelope | null {
  if (payload.command !== "/jig") return null;
  const appId = nonEmptyString(payload.api_app_id);
  const teamId = nonEmptyString(payload.team_id);
  const chatUserId = nonEmptyString(payload.user_id);
  const text = typeof payload.text === "string" ? payload.text : undefined;
  if (
    appId === undefined ||
    teamId === undefined ||
    chatUserId === undefined ||
    text === undefined
  ) {
    return null;
  }
  const action = parseSlashCommandAction(text);
  if (action === null) return null;
  return {
    envelopeId,
    interactionId: nonEmptyString(payload.trigger_id) ?? envelopeId,
    appId,
    teamId,
    enterpriseId: nonEmptyString(payload.enterprise_id) ?? null,
    ...optionalField("channelId", nonEmptyString(payload.channel_id)),
    ...optionalField("responseUrl", nonEmptyString(payload.response_url)),
    actor: { chatUserId, userTeamId: teamId },
    action,
  };
}

function isInteractionFrameType(parsed: unknown): boolean {
  return (
    isJsonObject(parsed) &&
    (parsed.type === "interactive" || parsed.type === "slash_commands")
  );
}

/** Parse one raw Socket Mode JSON frame into a `SlackInteractionEnvelope`, if applicable. */
export function parseSocketModeEnvelope(
  raw: unknown,
): SlackInteractionEnvelope | null {
  if (!isJsonObject(raw) || typeof raw.envelope_id !== "string") return null;
  if (!isJsonObject(raw.payload)) return null;
  if (raw.type === "interactive") {
    return parseInteractiveEnvelope(raw.envelope_id, raw.payload);
  }
  if (raw.type === "slash_commands") {
    return parseSlashEnvelope(raw.envelope_id, raw.payload);
  }
  return null;
}

async function openSocketUrl(
  apiBaseUrl: string,
  appToken: string,
  fetchFn: typeof fetch,
  allowLoopbackHttp: boolean,
  signal: AbortSignal,
): Promise<Outcome<string, SlackSocketModeErrorCode>> {
  const endpoint = allowedUrl(
    `${apiBaseUrl.replace(/\/+$/, "")}/apps.connections.open`,
    "http",
    allowLoopbackHttp,
  );
  if (endpoint === null) return failed("invalid-config");
  const openController = new AbortController();
  const onAbort = () => openController.abort();
  if (signal.aborted) openController.abort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => openController.abort(),
    DEFAULT_OPEN_TIMEOUT_MS,
  );

  let rawBody: string;
  let status: number;
  let responseOk: boolean;
  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${appToken}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "error",
      signal: openController.signal,
    });
    status = response.status;
    responseOk = response.ok;
    rawBody = await response.text();
  } catch {
    return failed("dependency-unavailable");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
  if (status === 401 || status === 403) return failed("unauthorized");
  if (!responseOk) return failed("dependency-unavailable");
  const parsed = parseJson(rawBody);
  if (!isJsonObject(parsed)) return failed("dependency-unavailable");
  if (parsed.ok !== true || typeof parsed.url !== "string") {
    return parsed.error === "invalid_auth" || parsed.error === "not_authed"
      ? failed("unauthorized")
      : failed("dependency-unavailable");
  }
  const wsUrl = allowedUrl(parsed.url, "ws", allowLoopbackHttp);
  return wsUrl === null ? failed("dependency-unavailable") : ok(wsUrl);
}

/**
 * Start an outbound-only Slack Socket Mode client. Opens no listening socket.
 */
export async function startSlackSocketModeClient(
  options: SlackSocketModeOptions,
): Promise<Outcome<SlackSocketModeHandle, SlackSocketModeErrorCode>> {
  const fetchFn = options.fetchImpl ?? fetch;
  const apiBaseUrl = options.apiBaseUrl ?? DEFAULT_SLACK_API;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const controller = new AbortController();
  let stopped = false;
  let terminalFailed = false;
  let lifecycleStatus: SlackSocketModeStatus = { state: "connected" };
  const closedDeferred = Promise.withResolvers<SlackSocketModeClosed>();
  const reconnectDelayMs = Math.max(1, options.reconnectDelayMs ?? 1_000);
  const maxReconnectAttempts = Math.max(1, options.maxReconnectAttempts ?? 6);
  const handshakeTimeoutMs = Math.max(
    1,
    options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
  );
  const recoveryIntervalMs = Math.max(
    1,
    options.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS,
  );
  const retentionIntervalMs = Math.max(
    1,
    options.retentionIntervalMs ?? DEFAULT_RETENTION_INTERVAL_MS,
  );
  let reconnecting = false;
  /** The caller holds a handle only after the first open, so only then may a loss reconnect. */
  let opened = false;
  let openedAt = 0;
  let attempts = 0;
  let socket: WebSocket | null = null;
  let wakeMaintenance: (() => void) | undefined;
  let recoveryRequested = false;
  const inFlight = new Set<Promise<unknown>>();

  function enterTerminalFailure(reason: SlackSocketModeTerminalReason): void {
    if (stopped || terminalFailed) return;
    terminalFailed = true;
    lifecycleStatus = { state: "failed", reason };
    closedDeferred.resolve({ state: "failed", reason });
    wakeMaintenance?.();
  }

  const report = (
    phase:
      | "connect"
      | "envelope"
      | "reply"
      | "disconnect"
      | "recovery"
      | "retention",
    code: string,
  ) => {
    try {
      options.onDiagnostic?.({ phase, code });
    } catch {
      // Diagnostics are best-effort.
    }
  };

  function trackTask(promise: Promise<unknown>): void {
    const tracked = promise.finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
  }

  async function postPrivateReply(
    responseUrl: string | undefined,
    text: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (responseUrl === undefined) return;
    const safeUrl = allowedResponseUrl(responseUrl, allowLoopbackHttp);
    if (safeUrl === null) {
      report("reply", "disallowed-response-url");
      return;
    }
    try {
      const response = await fetchFn(safeUrl, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ response_type: "ephemeral", text }),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        report("reply", `http-${response.status}`);
      }
      await response.arrayBuffer();
    } catch (error) {
      report("reply", `reply-failed:${safeErrorCode(error)}`);
    }
  }

  function scheduleReconnect(reason: string): void {
    if (stopped || terminalFailed || reconnecting || !opened) return;
    reconnecting = true;
    lifecycleStatus = { state: "reconnecting", attempts };
    report("disconnect", reason);
    trackTask(reconnectLoop());
  }

  /** One reconnect attempt: connected, failed, or refused where retrying cannot help. */
  async function attemptReconnect(): Promise<"open" | "failed" | "refused"> {
    try {
      const res = await connect();
      if (res.ok) return "open";
      if (!stopped) report("connect", res.failure.code);
      return res.failure.code === "unauthorized" ? "refused" : "failed";
    } catch (error) {
      if (!stopped) {
        report("connect", `reconnect-error:${safeErrorCode(error)}`);
      }
      return "failed";
    }
  }

  function pauseBeforeRetry(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      controller.signal.addEventListener("abort", end, { once: true });
    });
  }

  /**
   * Attempts count across disconnects until a connection has lasted, so an
   * endpoint that opens and closes at once is paced and bounded too.
   */
  async function reconnectLoop(): Promise<void> {
    if (performance.now() - openedAt >= MAX_RECONNECT_DELAY_MS) attempts = 0;
    try {
      while (attempts < maxReconnectAttempts) {
        if (attempts > 0) {
          await pauseBeforeRetry(
            Math.min(
              MAX_RECONNECT_DELAY_MS,
              reconnectDelayMs * 2 ** (attempts - 1),
            ),
          );
        }
        if (stopped) return;
        attempts += 1;
        lifecycleStatus = { state: "reconnecting", attempts };
        const end = await attemptReconnect();
        // A socket that closed while this loop still ran scheduled nothing.
        if (end === "open" && socket?.readyState === WebSocket.OPEN) {
          lifecycleStatus = { state: "connected" };
          recoveryRequested = true;
          wakeMaintenance?.();
          return;
        }
        if (end === "refused") {
          enterTerminalFailure("unauthorized");
          return;
        }
      }
      if (!stopped) {
        report("connect", "reconnect-exhausted");
        enterTerminalFailure("reconnect-exhausted");
      }
    } finally {
      reconnecting = false;
    }
  }

  function sendFrameAck(ws: WebSocket, envelopeId: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) {
      report("envelope", "ack-socket-closed");
      return false;
    }
    try {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
      return true;
    } catch (error) {
      report("envelope", `ack-send-failed:${safeErrorCode(error)}`);
      return false;
    }
  }

  function handleMessage(ws: WebSocket, raw: string): void {
    const parsed = parseJson(raw);
    if (parsed === undefined) {
      report("envelope", "invalid-json");
      return;
    }
    if (isJsonObject(parsed) && parsed.type === "disconnect") {
      if (!stopped) {
        ws.close(1000, "refresh");
        scheduleReconnect("refresh-requested");
      }
      return;
    }
    const envelope = parseSocketModeEnvelope(parsed);
    if (envelope === null) {
      if (isInteractionFrameType(parsed)) {
        report("envelope", "invalid-envelope");
        const id = isJsonObject(parsed)
          ? nonEmptyString(parsed.envelope_id)
          : undefined;
        if (id !== undefined) sendFrameAck(ws, id);
      }
      return;
    }

    const responder: SlackInteractionResponder = {
      ack(envelopeId) {
        return sendFrameAck(ws, envelopeId);
      },
      async replyPrivate({ envelope: env, text }, signal) {
        await postPrivateReply(env.responseUrl, text, signal);
      },
    };

    trackTask(
      options.bridge
        .handleInteraction(envelope, responder, { signal: controller.signal })
        .then((outcome) => {
          if (!outcome.ok) report("envelope", outcome.failure.code);
        })
        .catch((error) =>
          report("envelope", `handler-defect:${safeErrorCode(error)}`),
        ),
    );
  }

  async function connect(): Promise<Outcome<void, SlackSocketModeErrorCode>> {
    const urlResult = await openSocketUrl(
      apiBaseUrl,
      options.appToken,
      fetchFn,
      allowLoopbackHttp,
      controller.signal,
    );
    if (!urlResult.ok) return urlResult;
    if (stopped) return failed("dependency-unavailable");

    let ws: WebSocket;
    try {
      ws = new WebSocket(urlResult.value);
    } catch (error) {
      report("connect", `socket-init-failed:${safeErrorCode(error)}`);
      return failed("dependency-unavailable");
    }
    socket = ws;

    const handshake =
      Promise.withResolvers<Outcome<void, SlackSocketModeErrorCode>>();
    const handshakeTimer = setTimeout(() => {
      report("connect", "handshake-timeout");
      if (socket === ws) socket = null;
      try {
        ws.close();
      } catch {
        // Socket already closed.
      }
      handshake.resolve(failed("dependency-unavailable"));
    }, handshakeTimeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(handshakeTimer);
      opened = true;
      openedAt = performance.now();
      handshake.resolve(ok(undefined));
    });
    ws.addEventListener("error", () => {
      clearTimeout(handshakeTimer);
      report("connect", "socket-error");
      handshake.resolve(failed("dependency-unavailable"));
    });
    ws.addEventListener("close", () => {
      clearTimeout(handshakeTimer);
      // A close before open settles the pending attempt (no-op once settled).
      handshake.resolve(failed("dependency-unavailable"));
      if (!stopped && socket === ws && !reconnecting) {
        scheduleReconnect("socket-closed");
      }
    });
    ws.addEventListener("message", (event) => {
      handleMessage(ws, String(event.data));
    });

    return handshake.promise;
  }

  function waitMaintenance(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", end);
        wakeMaintenance = undefined;
        resolve();
      };
      const timer = setTimeout(end, ms);
      wakeMaintenance = end;
      controller.signal.addEventListener("abort", end, { once: true });
    });
  }

  async function runRecoveryPass(): Promise<void> {
    try {
      const recovered = await options.bridge.recoverPending({
        signal: controller.signal,
      });
      if (!recovered.ok && !stopped) {
        report("recovery", recovered.failure.code);
      }
    } catch (error) {
      if (!stopped)
        report("recovery", `recovery-error:${safeErrorCode(error)}`);
    }
  }

  async function runRetentionPass(): Promise<void> {
    try {
      const pruned = await options.bridge.pruneExpired({
        signal: controller.signal,
      });
      if (!pruned.ok && !stopped) {
        report("retention", pruned.failure.code);
      }
    } catch (error) {
      if (!stopped) {
        report("retention", `retention-error:${safeErrorCode(error)}`);
      }
    }
  }

  /**
   * Client-owned maintenance loop: runs startup and periodic recovery for
   * acknowledged pending interactions and bounded retention pruning for settled
   * rows until `stop()` aborts the client signal.
   */
  async function maintenanceLoop(): Promise<void> {
    let nextRetentionAt = 0;
    while (!stopped && !terminalFailed && !controller.signal.aborted) {
      recoveryRequested = false;
      await runRecoveryPass();
      if (stopped || terminalFailed || controller.signal.aborted) return;
      const now = performance.now();
      if (now >= nextRetentionAt) {
        await runRetentionPass();
        nextRetentionAt = performance.now() + retentionIntervalMs;
      }
      if (
        stopped ||
        terminalFailed ||
        controller.signal.aborted ||
        recoveryRequested
      ) {
        continue;
      }
      const untilRetention = Math.max(1, nextRetentionAt - performance.now());
      await waitMaintenance(Math.min(recoveryIntervalMs, untilRetention));
    }
  }

  const connected = await connect();
  if (!connected.ok) {
    stopped = true;
    controller.abort();
    return connected;
  }
  trackTask(maintenanceLoop());

  return ok({
    status() {
      return lifecycleStatus;
    },
    closed: closedDeferred.promise,
    async stop() {
      stopped = true;
      if (!terminalFailed) {
        lifecycleStatus = { state: "stopped" };
        closedDeferred.resolve({ state: "stopped" });
      }
      controller.abort();
      if (socket !== null) {
        try {
          socket.close(1000, "shutdown");
        } catch {
          // Socket already closed.
        }
        socket = null;
      }
      await Promise.allSettled([...inFlight]);
    },
  });
}
