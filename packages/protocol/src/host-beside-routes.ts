// Scope: routes a dispatcher calls on the host listener beside the frozen Hub
// 1.0 contract, with their JSON Schemas so compatibility checks cover them
// alongside the contract bindings and viewer beside-routes.
import type {
  MessageBinding,
  RouteBinding,
} from "./contract/binding-runtime.ts";
import {
  isJiraFactsReply,
  isJiraFactsRequest,
  isJiraStopReply,
  isJiraStopRequest,
  JIRA_FACTS_PATH,
  JIRA_FACTS_REPLY_SHAPE,
  JIRA_FACTS_REQUEST_SHAPE,
  JIRA_STOP_PATH,
  JIRA_STOP_REPLY_SHAPE,
  JIRA_STOP_REQUEST_SHAPE,
} from "./jira-claim.ts";
import {
  HELLO_V2_INSTALLED_SHAPE,
  HELLO_V2_PATH,
  HELLO_V2_ROLLOUT_SHAPE,
  isHelloV2Reply,
  isHelloV2Request,
  isSwitchReply,
  isSwitchRequest,
  SWITCH_PATH,
  SWITCH_REPLY_SHAPE,
  SWITCH_REQUEST_SHAPE,
} from "./rolling-upgrade/host-messages.ts";
import {
  isSentTextReply,
  isSentTextRequest,
  SENT_TEXT_PATH,
  SENT_TEXT_REPLY_SHAPE,
  SENT_TEXT_REQUEST_SHAPE,
} from "./sent-text.ts";

/** Build a v2 `host.hello` message schema by extending a v1 schema with one required payload field. */
export function extendHostHelloV2Schema(
  baseV1Schema: Record<string, unknown>,
  field: "installed" | "rollout",
  extraSchema: Record<string, unknown>,
): Record<string, unknown> {
  const props = { ...(baseV1Schema.properties as Record<string, unknown>) };
  const payload = { ...(props.payload as Record<string, unknown>) };
  const payloadProps = {
    ...(payload.properties as Record<string, unknown>),
    [field]: extraSchema,
  };
  const payloadRequired = Array.isArray(payload.required)
    ? [...(payload.required as string[]), field]
    : [field];
  return {
    ...baseV1Schema,
    properties: {
      ...props,
      v: { const: 2 },
      payload: {
        ...payload,
        required: payloadRequired,
        properties: payloadProps,
      },
    },
  };
}

function hostRoute(
  name: string,
  path: string,
  request: MessageBinding,
  reply: MessageBinding,
  version = 1,
): RouteBinding {
  return {
    name,
    opIds: [],
    endpoints: [
      { method: "POST", path, listener: "host", direction: "client-to-hub" },
    ],
    version,
    idempotencyClass: "state-idempotent",
    request,
    replies: [reply],
    deliveries: [],
  };
}

export const HOST_BESIDE_ROUTES: readonly RouteBinding[] = [
  hostRoute(
    "rollout.switch",
    SWITCH_PATH,
    {
      kind: "rollout.switch",
      check: isSwitchRequest,
      schema: SWITCH_REQUEST_SHAPE.schema,
    },
    {
      kind: "rollout.switch",
      check: isSwitchReply,
      schema: SWITCH_REPLY_SHAPE.schema,
    },
  ),
  hostRoute(
    "effect.sent-text",
    SENT_TEXT_PATH,
    {
      kind: "effect.sent-text",
      check: isSentTextRequest,
      schema: SENT_TEXT_REQUEST_SHAPE.schema,
    },
    {
      kind: "effect.sent-text",
      check: isSentTextReply,
      schema: SENT_TEXT_REPLY_SHAPE.schema,
    },
  ),
  hostRoute(
    "jira-claim.facts",
    JIRA_FACTS_PATH,
    {
      kind: "jira-claim.facts",
      check: isJiraFactsRequest,
      schema: JIRA_FACTS_REQUEST_SHAPE.schema,
    },
    {
      kind: "jira-claim.facts",
      check: isJiraFactsReply,
      schema: JIRA_FACTS_REPLY_SHAPE.schema,
    },
  ),
  hostRoute(
    "jira-claim.stop",
    JIRA_STOP_PATH,
    {
      kind: "jira-claim.stop",
      check: isJiraStopRequest,
      schema: JIRA_STOP_REQUEST_SHAPE.schema,
    },
    {
      kind: "jira-claim.stop",
      check: isJiraStopReply,
      schema: JIRA_STOP_REPLY_SHAPE.schema,
    },
  ),
];

export const HOST_HELLO_V2_SPEC = {
  name: "host.hello",
  path: HELLO_V2_PATH,
  version: 2,
  isRequest: isHelloV2Request,
  isReply: isHelloV2Reply,
  installedSchema: () =>
    (HELLO_V2_INSTALLED_SHAPE.schema?.() ?? {}) as Record<string, unknown>,
  rolloutSchema: () =>
    (HELLO_V2_ROLLOUT_SHAPE.schema?.() ?? {}) as Record<string, unknown>,
} as const;
