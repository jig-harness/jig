// Scope: what a token may ask of the Hub, decided here and nowhere else. The
// Hub's check, the description it serves and `jig hub` all read this list. A
// call that is not in it is refused to every token until somebody decides.
import type { CliCalls } from "../generated/contract/bindings/cli.ts";
import type { McpCalls } from "../generated/contract/bindings/mcp.ts";
import { API_DESCRIBE_ROUTE } from "./api-describe.ts";
import type { RouteBinding } from "./contract/binding-runtime.ts";
import { HEALTH_DELIVERIES_ROUTE } from "./delivered-usage.ts";
import { HEALTH_TOTALS_ROUTE } from "./health-totals.ts";
import { HEALTH_USE_ROUTE } from "./health-use.ts";
import { EXPORT_ROUTES } from "./hub-export.ts";
import { INBOX_ROUTES } from "./inbox-post.ts";
import { PRIORITIES_STATUS_ROUTE } from "./priorities-status.ts";
import { TEAM_ROUTES } from "./teams.ts";
import { TOPIC_ROUTES } from "./topic-calls.ts";
import { WORK_ROUNDS_ROUTE } from "./work-rounds.ts";

/** The calls beside the frozen contract that a page and a token both make. */
export const BESIDE_ROUTES = {
  [HEALTH_TOTALS_ROUTE.name]: HEALTH_TOTALS_ROUTE,
  [HEALTH_DELIVERIES_ROUTE.name]: HEALTH_DELIVERIES_ROUTE,
  [HEALTH_USE_ROUTE.name]: HEALTH_USE_ROUTE,
  [WORK_ROUNDS_ROUTE.name]: WORK_ROUNDS_ROUTE,
  [PRIORITIES_STATUS_ROUTE.name]: PRIORITIES_STATUS_ROUTE,
  ...INBOX_ROUTES,
} as const;

/** The calls beside the frozen contract that only a token makes. */
export const TOKEN_ONLY_ROUTES = {
  [API_DESCRIBE_ROUTE.name]: API_DESCRIBE_ROUTE,
  ...TEAM_ROUTES,
  ...EXPORT_ROUTES,
  ...TOPIC_ROUTES,
} as const;

type Decision =
  /** Open to a token that holds a capability the call names. */
  | "by-capability"
  /** Open to every valid token. It tells the token only of itself. */
  | "any-token"
  /** Open to a token that a person made for an agent, and to no other. Which
   * topics it reaches is asked for each one. */
  | "agent-token"
  /** A person's own session makes this call, and no token does. */
  | "never";

/** Every name of these calls. A route whose name is only some text would let
 * the list below pass without a decision about it, so it asks for one that
 * nobody can give. */
export type Named<Calls> = string extends keyof Calls
  ? "a route here lacks a literal name"
  : keyof Calls;

const DECISIONS = {
  "api.describe": "any-token",
  "viewer.hello": "any-token",
  "hub.version": "any-token",
  "viewer.token.list": "any-token",
  "viewer.token.revoke": "any-token",
  "viewer.token.issue": "never",
  "viewer.token.refresh": "never",
  "decision.ask": "agent-token",
  "export.page": "by-capability",
  "export.start": "by-capability",
  "health.check": "by-capability",
  "health.deliveries": "by-capability",
  "health.totals": "by-capability",
  "health.use": "by-capability",
  "host.capacity": "by-capability",
  "inbox.list": "by-capability",
  "inbox.post": "by-capability",
  "priorities.status": "by-capability",
  "receipt.get": "by-capability",
  "request.show": "by-capability",
  "task.write": "agent-token",
  "teams.create": "by-capability",
  "teams.history": "by-capability",
  "teams.list": "by-capability",
  "teams.remove": "by-capability",
  "teams.replace": "by-capability",
  "thread.get": "by-capability",
  "topic.read": "agent-token",
  "topic.wait": "agent-token",
  "topic.write": "agent-token",
  "viewer.changes": "by-capability",
  "viewer.snapshot": "by-capability",
  "work.hold": "by-capability",
  "work.list": "by-capability",
  "work.release": "by-capability",
  "work.retry": "by-capability",
  "work.rounds": "by-capability",
  "work.show": "by-capability",
  "work.stop": "by-capability",
} as const satisfies Record<
  Named<CliCalls & McpCalls & typeof BESIDE_ROUTES & typeof TOKEN_ONLY_ROUTES>,
  Decision
>;

type Decisions = typeof DECISIONS;
/** The name of every call that some token can make. */
export type TokenCall = {
  [Name in keyof Decisions]: Decisions[Name] extends "never" ? never : Name;
}[keyof Decisions];

type Decided = Pick<RouteBinding, "name" | "capabilities">;

const decisions: Readonly<Record<string, Decision | undefined>> = DECISIONS;

/** Whether some token can make this call. One that needs a capability and
 * names none is not decided. */
export const isTokenCall = ({ name, capabilities }: Decided): boolean => {
  const decision = decisions[name];
  return (
    decision === "any-token" ||
    decision === "agent-token" ||
    (decision === "by-capability" && !!capabilities?.length)
  );
};

/** Whether only a token for an agent can make this call. */
export const isAgentCall = ({ name }: Pick<Decided, "name">): boolean =>
  Object.hasOwn(decisions, name) && decisions[name] === "agent-token";

/** Whether a token that gives these capabilities now may make this call. One
 * whose person did not make it for an agent says so with `forAgent` left out. */
export const tokenMay = (
  call: Decided,
  held: readonly string[],
  forAgent = false,
): boolean =>
  isTokenCall(call) &&
  (forAgent || !isAgentCall(call)) &&
  (!call.capabilities || call.capabilities.some((one) => held.includes(one)));
