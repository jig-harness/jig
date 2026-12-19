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
  readonly onDiagnostic?: (event: {
    readonly phase: "connect" | "envelope" | "reply" | "disconnect";
    readonly code: string;
  }) => void;
}

export interface SlackSocketModeHandle {
  stop(): Promise<void>;
}

export type SlackSocketModeErrorCode =
  | "invalid-config"
  | "unauthorized"
  | "dependency-unavailable";

const DEFAULT_SLACK_API = "https://slack.com/api";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function allowedUrl(
  raw: string,
  protocols: readonly string[],
  allowLoopbackHttp: boolean,
): string | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (protocols.includes(parsed.protocol)) return parsed.toString();
  if (
    allowLoopbackHttp &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    (parsed.protocol === "http:" || parsed.protocol === "ws:")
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

function parseRevisionVerb(
  kind: "work.retry" | "work.release",
  repoId: string,
  workId: string,
  rawRev: string | undefined,
  rest: readonly string[],
): SlackActionPayload | null {
  const expectedEvidenceRevision = parsePositiveRevision(rawRev);
  if (expectedEvidenceRevision === null) return null;
  const reason = rest.join(" ").trim();
  return {
    kind,
    repoId,
    workId,
    expectedEvidenceRevision,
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
  if (scope === "attempt" || scope === "drive") {
    const reason = rest.join(" ").trim();
    return reason === ""
      ? null
      : { kind: "work.stop", repoId, workId, scope, reason };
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
    return parseRevisionVerb("work.retry", repoId, workId, fourth, rest);
  }
  if (verb === "release") {
    return parseRevisionVerb("work.release", repoId, workId, fourth, rest);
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
    ["https:"],
    allowLoopbackHttp,
  );
  if (endpoint === null) return failed("invalid-config");
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${appToken}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "error",
      signal,
    });
  } catch {
    return failed("dependency-unavailable");
  }
  if (response.status === 401 || response.status === 403) {
    return failed("unauthorized");
  }
  if (!response.ok) return failed("dependency-unavailable");
  const parsed = parseJson(await response.text());
  if (!isJsonObject(parsed)) return failed("dependency-unavailable");
  if (parsed.ok !== true || typeof parsed.url !== "string") {
    return parsed.error === "invalid_auth" || parsed.error === "not_authed"
      ? failed("unauthorized")
      : failed("dependency-unavailable");
  }
  const wsUrl = allowedUrl(parsed.url, ["wss:"], allowLoopbackHttp);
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
  let socket: WebSocket | null = null;
  const inFlight = new Set<Promise<unknown>>();

  const report = (
    phase: "connect" | "envelope" | "reply" | "disconnect",
    code: string,
  ) => {
    try {
      options.onDiagnostic?.({ phase, code });
    } catch {
      // Diagnostics are best-effort.
    }
  };

  async function postPrivateReply(
    responseUrl: string | undefined,
    text: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (responseUrl === undefined) return;
    const safeUrl = allowedUrl(responseUrl, ["https:"], allowLoopbackHttp);
    if (safeUrl === null) return;
    try {
      const response = await fetchFn(safeUrl, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ response_type: "ephemeral", text }),
        redirect: "error",
        signal,
      });
      await response.arrayBuffer();
    } catch {
      report("reply", "reply-failed");
    }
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
    const opened =
      Promise.withResolvers<Outcome<void, SlackSocketModeErrorCode>>();
    const ws = new WebSocket(urlResult.value);
    socket = ws;

    ws.addEventListener("open", () => opened.resolve(ok(undefined)));
    ws.addEventListener("error", () => {
      report("connect", "socket-error");
      opened.resolve(failed("dependency-unavailable"));
    });
    ws.addEventListener("message", (event) => {
      const parsed = parseJson(String(event.data));
      if (parsed === undefined) {
        report("envelope", "invalid-json");
        return;
      }
      if (isJsonObject(parsed) && parsed.type === "disconnect") {
        report("disconnect", "refresh-requested");
        if (!stopped) {
          ws.close(1000, "refresh");
          void connect().then((res) => {
            if (!res.ok) report("connect", res.failure.code);
          });
        }
        return;
      }
      const envelope = parseSocketModeEnvelope(parsed);
      if (envelope === null) return;

      const responder: SlackInteractionResponder = {
        ack(envelopeId) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ envelope_id: envelopeId }));
          }
        },
        async replyPrivate({ envelope: env, text }, signal) {
          await postPrivateReply(env.responseUrl, text, signal);
        },
      };

      const task = options.bridge
        .handleInteraction(envelope, responder, { signal: controller.signal })
        .catch(() => report("envelope", "handler-defect"))
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
    });

    return opened.promise;
  }

  const connected = await connect();
  if (!connected.ok) return connected;

  return ok({
    async stop() {
      stopped = true;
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
