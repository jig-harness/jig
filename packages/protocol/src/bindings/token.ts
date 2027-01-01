// Scope: every call a token can make, for a client that holds one: the calls of
// the contract and those beside it, as src/token-calls.ts decides.
import { cli, type CliCalls } from "../../generated/contract/bindings/cli.ts";
import type { ErrorEnvelope } from "../../generated/contract/types.ts";
import type { ApiDescribeReply, ApiDescribeRequest } from "../api-describe.ts";
import type {
  AudienceBinding,
  RouteBinding,
} from "../contract/binding-runtime.ts";
import { isViewerError } from "../contract/viewer-wire.ts";
import type {
  HealthDeliveriesReply,
  HealthDeliveriesRequest,
} from "../delivered-usage.ts";
import type {
  HealthTotalsReply,
  HealthTotalsRequest,
} from "../health-totals.ts";
import type { HealthUseReply, HealthUseRequest } from "../health-use.ts";
import type {
  ExportPageReply,
  ExportPageRequest,
  ExportStartReply,
  ExportStartRequest,
} from "../hub-export.ts";
import type {
  InboxListReply,
  InboxListRequest,
  InboxPostReply,
  InboxPostRequest,
} from "../inbox-post.ts";
import type {
  PrioritiesStatusReply,
  PrioritiesStatusRequest,
} from "../priorities-status.ts";
import type { TeamCalls } from "../teams.ts";
import type { TopicCalls } from "../topic-calls.ts";
import {
  BESIDE_ROUTES,
  isTokenCall,
  TOKEN_ONLY_ROUTES,
  type TokenCall,
} from "../token-calls.ts";
import type { WorkRoundsReply, WorkRoundsRequest } from "../work-rounds.ts";

type Call<Request, Reply> = { request: Request; reply: Reply | ErrorEnvelope };
type BesideCalls = {
  "api.describe": Call<ApiDescribeRequest, ApiDescribeReply>;
  "export.page": Call<ExportPageRequest, ExportPageReply>;
  "export.start": Call<ExportStartRequest, ExportStartReply>;
  "health.deliveries": Call<HealthDeliveriesRequest, HealthDeliveriesReply>;
  "health.totals": Call<HealthTotalsRequest, HealthTotalsReply>;
  "health.use": Call<HealthUseRequest, HealthUseReply>;
  "inbox.list": Call<InboxListRequest, InboxListReply>;
  "inbox.post": Call<InboxPostRequest, InboxPostReply>;
  "priorities.status": Call<PrioritiesStatusRequest, PrioritiesStatusReply>;
  "work.rounds": Call<WorkRoundsRequest, WorkRoundsReply>;
} & {
  [Name in keyof TeamCalls]: Call<
    TeamCalls[Name]["request"],
    TeamCalls[Name]["reply"]
  >;
} & {
  [Name in keyof TopicCalls]: Call<
    TopicCalls[Name]["request"],
    TopicCalls[Name]["reply"]
  >;
};
export type TokenCalls = Pick<CliCalls & BesideCalls, TokenCall>;

/** A page reads a refusal by its status. A command line reads the envelope. */
const withRefusal = (route: RouteBinding): RouteBinding => ({
  ...route,
  replies: [...route.replies, { kind: "error", check: isViewerError }],
});

export const tokenCalls: AudienceBinding<TokenCalls> = {
  name: "token",
  routes: Object.fromEntries(
    [
      ...Object.values(cli.routes),
      ...Object.values(BESIDE_ROUTES).map(withRefusal),
      ...Object.values(TOKEN_ONLY_ROUTES).map(withRefusal),
    ]
      .filter(isTokenCall)
      .map((route) => [route.name, route]),
  ),
};
