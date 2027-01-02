import {
  ACTIVE_WORK_HEADER,
  type ErrorEnvelope,
  FOLLOWUP_WRITES_HEADER,
  PAUSED_LANE_HEADER,
  PULL_STANDING_HEADER,
  TOKEN_AGENT_HEADER,
  VIEWER_ICONS_ACCEPT,
  WORK_PARENT_REF_HEADER,
  WORK_TIMING_ACCEPT,
} from "@jig/protocol/contract";
import {
  type BrowserCalls,
  VIEWER_HELLO_MAX_BYTES,
} from "@jig/protocol/bindings/browser";
import {
  type AudienceBinding,
  createClient,
  type Wire,
} from "@jig/protocol/binding-runtime";
import {
  type AnswerReceipt,
  DECISION_ROUTES,
  type DecisionAnswer,
  type DecisionCall,
  type DecisionLater,
  type DecisionList,
  type DecisionListed,
  type DecisionTell,
  type LaterReceipt,
  MAX_DECISION_LIST_BYTES,
  REPORTED_ANSWERS_HEADER,
  type TellReceipt,
} from "@jig/protocol/decision-calls";
import {
  HEALTH_DELIVERIES_ROUTE,
  type HealthDeliveriesReply,
  type HealthDeliveriesRequest,
} from "@jig/protocol/delivered-usage";
import {
  HEALTH_STALL_ROUTE,
  type HealthStallReply,
  type HealthStallRequest,
} from "@jig/protocol/health-stall";
import {
  CYCLE_MEDIAN_HEADER,
  HEALTH_TOTALS_ROUTE,
  type HealthTotalsReply,
  type HealthTotalsRequest,
} from "@jig/protocol/health-totals";
import {
  HEALTH_CACHING_ROUTE,
  type HealthCachingReply,
  type HealthCachingRequest,
} from "@jig/protocol/cache-use";
import {
  HEALTH_USE_ROUTE,
  type HealthUseReply,
  type HealthUseRequest,
} from "@jig/protocol/health-use";
import {
  INBOX_LIST_ROUTE,
  type InboxListReply,
  type InboxListRequest,
  MAX_INBOX_LIST_BYTES,
} from "@jig/protocol/inbox-post";
import {
  MAX_PRIORITIES_STATUS_BYTES,
  PRIORITIES_STATUS_ROUTE,
  type PrioritiesStatusReply,
  type PrioritiesStatusRequest,
} from "@jig/protocol/priorities-status";
import { NEWER_ENTRIES_HEADER } from "@jig/protocol/topic-calls";
import {
  WORK_DIFF_ROUTE,
  type WorkDiffReply,
  type WorkDiffRequest,
} from "@jig/protocol/work-diff";
import {
  WORK_ROUNDS_ROUTE,
  OPEN_COMMENTS_HEADER,
  ROUND_READS_HEADER,
  type WorkRoundsReply,
  type WorkRoundsRequest,
} from "@jig/protocol/work-rounds";
import {
  WRITE_ROUTES,
  WRITE_TEXT_HEADER,
  type WriteCheckReply,
  type WriteCheckRequest,
  type WriteSettleReply,
  type WriteSettleRequest,
} from "@jig/protocol/write-check";
import {
  ROLLOUT_STATUS_ROUTE,
  type RolloutStatusReply,
  type RolloutStatusRequest,
} from "@jig/protocol/rolling-upgrade-viewer";
import {
  MAX_OWN_TOPICS_BYTES,
  type OwnTopicsReply,
  type OwnTopicsRequest,
  TOPIC_OWN_ROUTE,
} from "@jig/protocol/topic-own";
import {
  MAX_TOPIC_PAGE_BYTES,
  type TopicArchive,
  type TopicArchived,
  type TopicList,
  TOPIC_PAGE_ROUTES,
  type TopicPageAsked,
  type TopicPageCall,
  type TopicPaged,
  type TopicQuestionAsked,
  type TopicQuestionRecord,
  type TopicsListed,
} from "@jig/protocol/topic-page";
import {
  PUSH_ROUTES,
  QUESTION_NOTICES_HEADER,
  type PushConfigReply,
  type PushConfigRequest,
  type PushSubscribeReply,
  type PushSubscribeRequest,
  type PushUnsubscribeReply,
  type PushUnsubscribeRequest,
} from "@jig/protocol/web-push";
import {
  MAX_WORKING_SET_BYTES,
  WORKING_SET_ROUTE,
  type WorkingSetReply,
  type WorkingSetRequest,
} from "@jig/protocol/working-set";
import {
  type DoneReceipt,
  TASK_ROUTES,
  type TaskCall,
  type TaskDone,
  type TaskList,
  type TasksListed,
  type TaskTell,
  type TaskTellReceipt,
} from "@jig/protocol/task-calls";

/** One call of a page about topics, their questions or their tasks. */
type PageCall<
  N extends DecisionCall | TaskCall | TopicPageCall,
  Asked,
  Told,
> = {
  request: { kind: N; v: 1; id: string; payload: Asked };
  reply:
    | { kind: N; v: 1; id: string; replyTo: string; payload: Told }
    | ErrorEnvelope;
};

/** What the dashboard asks: the contract's browser calls, rollout, totals, and Web Push. */
export type ViewerCalls = BrowserCalls & {
  "decision.list": PageCall<"decision.list", DecisionList, DecisionListed>;
  "decision.answer": PageCall<"decision.answer", DecisionAnswer, AnswerReceipt>;
  "decision.tell": PageCall<"decision.tell", DecisionTell, TellReceipt>;
  "decision.later": PageCall<"decision.later", DecisionLater, LaterReceipt>;
  "task.list": PageCall<"task.list", TaskList, TasksListed>;
  "task.done": PageCall<"task.done", TaskDone, DoneReceipt>;
  "task.tell": PageCall<"task.tell", TaskTell, TaskTellReceipt>;
  "topic.list": PageCall<"topic.list", TopicList, TopicsListed>;
  "topic.page": PageCall<"topic.page", TopicPageAsked, TopicPaged>;
  "topic.question": PageCall<
    "topic.question",
    TopicQuestionAsked,
    TopicQuestionRecord
  >;
  "topic.archive": PageCall<"topic.archive", TopicArchive, TopicArchived>;
  "rollout.status": {
    request: RolloutStatusRequest;
    reply: RolloutStatusReply | ErrorEnvelope;
  };
  "health.totals": {
    request: HealthTotalsRequest;
    reply: HealthTotalsReply | ErrorEnvelope;
  };
  "health.deliveries": {
    request: HealthDeliveriesRequest;
    reply: HealthDeliveriesReply | ErrorEnvelope;
  };
  "health.stall": {
    request: HealthStallRequest;
    reply: HealthStallReply | ErrorEnvelope;
  };
  "health.use": {
    request: HealthUseRequest;
    reply: HealthUseReply | ErrorEnvelope;
  };
  "health.caching": {
    request: HealthCachingRequest;
    reply: HealthCachingReply | ErrorEnvelope;
  };
  "priorities.status": {
    request: PrioritiesStatusRequest;
    reply: PrioritiesStatusReply | ErrorEnvelope;
  };
  "inbox.list": {
    request: InboxListRequest;
    reply: InboxListReply | ErrorEnvelope;
  };
  "topic.own": {
    request: OwnTopicsRequest;
    reply: OwnTopicsReply | ErrorEnvelope;
  };
  "work.diff": {
    request: WorkDiffRequest;
    reply: WorkDiffReply | ErrorEnvelope;
  };
  "work.rounds": {
    request: WorkRoundsRequest;
    reply: WorkRoundsReply | ErrorEnvelope;
  };
  "write.check": {
    request: WriteCheckRequest;
    reply: WriteCheckReply | ErrorEnvelope;
  };
  "write.settle": {
    request: WriteSettleRequest;
    reply: WriteSettleReply | ErrorEnvelope;
  };
  "push.config": {
    request: PushConfigRequest;
    reply: PushConfigReply | ErrorEnvelope;
  };
  "push.subscribe": {
    request: PushSubscribeRequest;
    reply: PushSubscribeReply | ErrorEnvelope;
  };
  "push.unsubscribe": {
    request: PushUnsubscribeRequest;
    reply: PushUnsubscribeReply | ErrorEnvelope;
  };
  "working-set": {
    request: WorkingSetRequest;
    reply: WorkingSetReply | ErrorEnvelope;
  };
};

export type ViewerDataRoute =
  | "work.list"
  | "work.show"
  | "merge.show"
  | "work.publication.show"
  | "host.capacity"
  | "receipt.get"
  | "thread.get";
export type ViewerStatusRoute =
  | "rollout.status"
  | "priorities.status"
  | "inbox.list";
export type ViewerSessionRoute =
  | ViewerDataRoute
  | "viewer.snapshot"
  | "request.show"
  | ViewerStatusRoute
  | `health.${"totals" | "deliveries" | "stall" | "use" | "caching"}`
  | "work.diff"
  | "work.rounds"
  | "topic.own"
  | "viewer.token.list"
  | "push.config"
  | Mutation;
export type ViewerAnswer<N extends ViewerSessionRoute> = Exclude<
  ViewerCalls[N]["reply"],
  { kind: "error" }
>["payload"];

import { type HubPause, pauseOf } from "./pause-words.ts";
import { readPosition, type ReadPosition } from "./view-position.ts";

type Route =
  | "viewer.hello"
  | "viewer.snapshot"
  | "viewer.changes"
  | "work.list"
  | "work.show"
  | "merge.show"
  | "work.publication.show"
  | "host.capacity"
  | "receipt.get"
  | "thread.get"
  | "request.show"
  | "rollout.status"
  | "health.totals"
  | "health.deliveries"
  | "health.stall"
  | "health.use"
  | "health.caching"
  | "work.diff"
  | "work.rounds"
  | "priorities.status"
  | "inbox.list"
  | "topic.own"
  | "viewer.token.list"
  | "push.config"
  | Mutation;

/** Calls that carry the session's synchronizer token: each that changes Hub
 * state, and every one about a topic, a question or a task of it. */
export type Mutation =
  | DecisionCall
  | TaskCall
  | TopicPageCall
  | "work.dispatch"
  | "merge.wish"
  | "merge.withdraw"
  | "work.publication.decide"
  | "work.answer"
  | "write.check"
  | "write.settle"
  | "work.retry"
  | "work.hold"
  | "work.release"
  | "work.stop"
  | "viewer.token.issue"
  | "viewer.token.revoke"
  | "push.subscribe"
  | "push.unsubscribe"
  | "working-set";

type Reply<N extends Route> = Exclude<ViewerCalls[N]["reply"], ErrorEnvelope>;

/** Reads that the Hub answers on the session listener only with the
 * session's synchronizer token. */
export const SIGNED_READS: ReadonlySet<string> = new Set([
  "health.stall",
  "inbox.list",
  "topic.own",
]);

/** The time a snapshot page has before its read is aborted. */
export const SNAPSHOT_TIMEOUT_MS = 5_000;

const limits: Record<
  Route,
  readonly [timeoutMs: number, responseBytes: number]
> = {
  "viewer.hello": [5_000, VIEWER_HELLO_MAX_BYTES],
  "viewer.snapshot": [SNAPSHOT_TIMEOUT_MS, 4_194_304],
  "viewer.changes": [40_000, 4_194_304],
  "work.list": [5_000, 1_048_576],
  "work.show": [5_000, 1_048_576],
  "merge.show": [5_000, 1_048_576],
  "merge.wish": [5_000, 16_384],
  "merge.withdraw": [5_000, 16_384],
  "work.publication.show": [2_000, 1_048_576],
  "work.publication.decide": [5_000, 16_384],
  "work.answer": [5_000, 16_384],
  "decision.list": [5_000, MAX_DECISION_LIST_BYTES],
  "decision.answer": [5_000, 16_384],
  "decision.tell": [5_000, 16_384],
  "decision.later": [5_000, 16_384],
  "task.list": [5_000, MAX_DECISION_LIST_BYTES],
  "task.done": [5_000, 16_384],
  "task.tell": [5_000, 16_384],
  "topic.list": [5_000, MAX_TOPIC_PAGE_BYTES],
  "topic.page": [5_000, MAX_TOPIC_PAGE_BYTES],
  "topic.question": [5_000, MAX_TOPIC_PAGE_BYTES],
  "topic.archive": [5_000, 16_384],
  // The Hub asks GitHub before it answers either of these.
  "write.check": [15_000, 32_768],
  "write.settle": [15_000, 16_384],
  "work.dispatch": [10_000, 16_384],
  "host.capacity": [2_000, 1_048_576],
  "receipt.get": [2_000, 524_288],
  "thread.get": [5_000, 1_048_576],
  "request.show": [2_000, 32_768],
  "rollout.status": [5_000, 1_048_576],
  "health.totals": [5_000, 1_048_576],
  "health.deliveries": [5_000, 1_048_576],
  "health.stall": [5_000, 4_096],
  "health.use": [5_000, 1_048_576],
  "health.caching": [5_000, 65_536],
  "work.diff": [5_000, 1_048_576],
  "work.rounds": [5_000, 1_048_576],
  "priorities.status": [5_000, MAX_PRIORITIES_STATUS_BYTES],
  "inbox.list": [5_000, MAX_INBOX_LIST_BYTES],
  "topic.own": [5_000, MAX_OWN_TOPICS_BYTES],
  "viewer.token.list": [2_000, 1_048_576],
  "viewer.token.issue": [2_000, 65_536],
  "viewer.token.revoke": [2_000, 16_384],
  "work.retry": [5_000, 16_384],
  "work.hold": [5_000, 16_384],
  "work.release": [5_000, 16_384],
  "work.stop": [5_000, 16_384],
  "push.config": [5_000, 16_384],
  "push.subscribe": [5_000, 16_384],
  "push.unsubscribe": [5_000, 16_384],
  "working-set": [5_000, MAX_WORKING_SET_BYTES],
};

export class ViewerError extends Error {
  readonly code: string;
  readonly traceId: string | undefined;
  readonly retryMs: number | undefined;
  /** What the Hub says of its pause. */
  readonly pause: HubPause | undefined;

  constructor(
    code: string,
    traceId?: string,
    retryMs?: number,
    cause?: unknown,
    pause?: HubPause,
  ) {
    super(code, { cause });
    this.code = code;
    this.traceId = traceId;
    this.retryMs = retryMs;
    this.pause = pause;
  }
}

/** The Hub said no, or was never asked: it recorded nothing. */
export class ViewerRefusal extends ViewerError {}

/** No answer began: neither the gateway nor the Hub was heard from. A call that
 * runs out of time is not one of these, since its answer may only be slow. */
export class Unreachable extends TypeError {}

export type ViewerTransport = (
  wire: Wire,
  headers: Headers,
  signal: AbortSignal,
) => Promise<Response>;

async function send(
  wire: Wire,
  headers: Headers,
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetch(wire.path, {
    method: wire.method,
    body: wire.body,
    credentials: "same-origin",
    // "error" would make a gateway's sign-in redirect look like no network.
    redirect: "manual",
    cache: "no-store",
    headers,
    signal,
  });
  if (response.type === "opaqueredirect") throw new ViewerError("redirected");
  return response;
}

/** Ends this browser's own session in the Hub. It is over as well when the Hub
 * no longer knew it, and the front then takes the cookie away. */
export async function endSession(): Promise<boolean> {
  const signal = AbortSignal.timeout(5_000);
  const token = await readSessionToken(signal);
  const { ok, status } = await fetch("/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    cache: "no-store",
    headers: token === undefined ? {} : { "x-jig-csrf": token },
    signal,
  });
  return ok || status === 401;
}

/** The synchronizer token of the session this browser holds, if it has one. */
async function readSessionToken(
  signal: AbortSignal,
): Promise<string | undefined> {
  const response = await fetch("/auth/me", {
    credentials: "same-origin",
    redirect: "manual",
    cache: "no-store",
    signal,
  });
  if (!response.ok) return undefined;
  const { csrfToken } = Object(JSON.parse(await boundedBody(response, 16_384)));
  return typeof csrfToken === "string" ? csrfToken : undefined;
}

export async function boundedBody(
  response: Response,
  limit: number,
): Promise<string> {
  if (!response.body) return "";
  let bytes = 0;
  let body = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new ViewerError("payload-too-large");
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

/** Codes the Hub may send although it recorded the change or still may. */
const inconclusive: ReadonlySet<string> = new Set([
  "deadline-passed",
  "internal-defect",
  "recovery-paused",
]);

function refusalOf(answer: ErrorEnvelope, unauthorized: boolean): ViewerError {
  const { meta, payload } = answer;
  const Failure = inconclusive.has(payload.code) ? ViewerError : ViewerRefusal;
  return new Failure(
    unauthorized && payload.code !== "csrf-failed"
      ? "unauthorized"
      : payload.code,
    meta?.traceId ?? payload.traceId,
    payload.retryMs ?? meta?.retryMs ?? undefined,
    undefined,
    pauseOf(payload),
  );
}

function unreadable(
  result: { readonly code: string },
  unauthorized: boolean,
  unseen: boolean,
): ViewerError {
  const code = unauthorized ? "unauthorized" : result.code;
  const Failure = unseen ? ViewerRefusal : ViewerError;
  return new Failure(code, undefined, undefined, result);
}

/** The browser binding with optional rollout and Web Push routes, refused as
 * every other call is. */
function withExtensions({
  name,
  routes,
}: AudienceBinding<BrowserCalls>): AudienceBinding<ViewerCalls> {
  const refusals = (routes["viewer.hello"]?.replies ?? []).filter(
    ({ kind }) => kind === "error",
  );
  const extend = <R extends { readonly replies: readonly unknown[] }>(
    route: R,
  ) => ({
    ...route,
    replies: [...route.replies, ...refusals],
  });
  return {
    name,
    routes: {
      ...routes,
      [ROLLOUT_STATUS_ROUTE.name]: extend(ROLLOUT_STATUS_ROUTE),
      [HEALTH_TOTALS_ROUTE.name]: extend(HEALTH_TOTALS_ROUTE),
      [HEALTH_DELIVERIES_ROUTE.name]: extend(HEALTH_DELIVERIES_ROUTE),
      [HEALTH_STALL_ROUTE.name]: extend(HEALTH_STALL_ROUTE),
      [HEALTH_USE_ROUTE.name]: extend(HEALTH_USE_ROUTE),
      [HEALTH_CACHING_ROUTE.name]: extend(HEALTH_CACHING_ROUTE),
      [WORK_DIFF_ROUTE.name]: extend(WORK_DIFF_ROUTE),
      [WORK_ROUNDS_ROUTE.name]: extend(WORK_ROUNDS_ROUTE),
      [PRIORITIES_STATUS_ROUTE.name]: extend(PRIORITIES_STATUS_ROUTE),
      [INBOX_LIST_ROUTE.name]: extend(INBOX_LIST_ROUTE),
      [TOPIC_OWN_ROUTE.name]: extend(TOPIC_OWN_ROUTE),
      "decision.list": extend(DECISION_ROUTES["decision.list"]),
      "decision.answer": extend(DECISION_ROUTES["decision.answer"]),
      "decision.tell": extend(DECISION_ROUTES["decision.tell"]),
      "decision.later": extend(DECISION_ROUTES["decision.later"]),
      "task.list": extend(TASK_ROUTES["task.list"]),
      "task.done": extend(TASK_ROUTES["task.done"]),
      "task.tell": extend(TASK_ROUTES["task.tell"]),
      "topic.list": extend(TOPIC_PAGE_ROUTES["topic.list"]),
      "topic.page": extend(TOPIC_PAGE_ROUTES["topic.page"]),
      "topic.question": extend(TOPIC_PAGE_ROUTES["topic.question"]),
      "topic.archive": extend(TOPIC_PAGE_ROUTES["topic.archive"]),
      "write.check": extend(WRITE_ROUTES["write.check"]),
      "write.settle": extend(WRITE_ROUTES["write.settle"]),
      "push.config": extend(PUSH_ROUTES["push.config"]),
      "push.subscribe": extend(PUSH_ROUTES["push.subscribe"]),
      "push.unsubscribe": extend(PUSH_ROUTES["push.unsubscribe"]),
      "working-set": extend(WORKING_SET_ROUTE),
    },
  };
}

/** Only the feed's replies may carry icons. */
const acceptOf = (kind: Route) =>
  kind === "viewer.snapshot" || kind === "viewer.changes"
    ? VIEWER_ICONS_ACCEPT
    : WORK_TIMING_ACCEPT;

export interface ViewerReadOptions {
  readonly csrfToken?: string | undefined;
  readonly onHeaders?: ((headers: Headers) => void) | undefined;
  readonly askMergeAgain?: boolean;
}

export class ViewerProtocol {
  #activeWork = false;
  /** Set once the Hub asked for it: a session signs its reads too. */
  #sessionToken: string | undefined;
  readonly #transport: ViewerTransport;
  readonly #readToken: typeof readSessionToken;
  readonly #binding: AudienceBinding<ViewerCalls>;

  constructor(
    binding: AudienceBinding<BrowserCalls>,
    transport: ViewerTransport = send,
    readToken = readSessionToken,
  ) {
    this.#readToken = readToken;
    this.#binding = withExtensions(binding);
    this.#transport = transport;
  }

  get activeWork(): boolean {
    return this.#activeWork;
  }

  async snapshot(
    payload: ViewerCalls["viewer.snapshot"]["request"]["payload"],
    capabilities: readonly string[],
    signal: AbortSignal,
  ) {
    let current = false;
    const reply = await this.read(
      "viewer.snapshot",
      payload,
      capabilities,
      signal,
      undefined,
      (headers) => {
        if (!payload.views.includes("work")) return;
        const offered = headers.get(ACTIVE_WORK_HEADER);
        this.#activeWork = offered === "1" || offered === "current";
        current = offered === "current";
      },
    );
    return { reply, current };
  }

  #requestProfile(kind: Route): Record<string, string> {
    if (kind === "viewer.hello")
      return {
        [ACTIVE_WORK_HEADER]: "1",
        "x-jig-operate-repositories": "1",
        "x-jig-review-logins": "1",
      };
    return this.#activeWork &&
      (kind === "viewer.snapshot" || kind === "viewer.changes")
      ? { [ACTIVE_WORK_HEADER]: "1" }
      : {};
  }

  #receiveProfile(kind: Route, headers: Headers): void {
    if (kind === "viewer.hello")
      this.#activeWork = headers.get(ACTIVE_WORK_HEADER) === "1";
  }

  /** Ask the Hub, as whoever the browser is to it. The page cannot see its own
   * session, so it learns of one, or of another one, when a read is refused for
   * want of the session's token. A write is never sent twice. */
  async read<N extends Route>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    capabilities: readonly string[],
    signal: AbortSignal,
    csrfToken?: string,
    onHeaders?: (headers: Headers) => void,
    askMergeAgain = false,
  ): Promise<Reply<N> & { viewPosition?: ReadPosition }> {
    const ask = (sessionToken?: string) =>
      this.#ask(kind, payload, capabilities, signal, {
        csrfToken,
        sessionToken,
        onHeaders,
        askMergeAgain,
      });
    if (csrfToken !== undefined) return await ask();
    try {
      return await ask(this.#sessionToken);
    } catch (error) {
      if (!(error instanceof ViewerError) || error.code !== "csrf-failed")
        throw error;
      const token = await this.#readToken(
        AbortSignal.any([signal, AbortSignal.timeout(limits[kind][0])]),
      );
      if (token === undefined) throw error;
      this.#sessionToken = token;
      return await ask(token);
    }
  }

  /** What this page understands of an answer, and the token that signs the
   * request. */
  #headers(
    kind: Route,
    token: string | undefined,
    askMergeAgain: boolean | undefined,
  ): Headers {
    const headers = new Headers({
      accept: acceptOf(kind),
      ...this.#requestProfile(kind),
      "x-jig-account-reasons": "1",
      "x-jig-account-details": "1",
      "x-jig-account-window-duration": "1",
      "x-jig-host-capacity-reason": "1",
      "x-jig-token-renewals": "1",
      [TOKEN_AGENT_HEADER]: "1",
      [QUESTION_NOTICES_HEADER]: "1",
      "x-jig-webhook-refusals": "1",
      "x-jig-reviewer-health": "1",
      "x-jig-source-reads": "1",
      "x-jig-work-ran-on": "1",
      "x-jig-work-rounds": "1",
      "x-jig-work-identity": "1",
      [WORK_PARENT_REF_HEADER]: "1",
      "x-jig-work-outside": "1",
      "x-jig-shown-occurrence": "1",
      "x-jig-hub-questions": "1",
      "x-jig-inbox-replaced": "1",
      "x-jig-work-run-facts": "1",
      "x-jig-work-attempt-contact": "1",
      "x-jig-attempt-decline": "1",
      [PAUSED_LANE_HEADER]: "1",
      [FOLLOWUP_WRITES_HEADER]: "1",
      [PULL_STANDING_HEADER]: "1",
      "x-jig-merge-wait-reason": "1",
      "x-jig-merge-blockers": "2",
      [ROUND_READS_HEADER]: "1",
      [CYCLE_MEDIAN_HEADER]: "1",
      [OPEN_COMMENTS_HEADER]: "1",
      "x-jig-partial-machine-metrics": "1",
      [WRITE_TEXT_HEADER]: "1",
      [REPORTED_ANSWERS_HEADER]: "1",
      [NEWER_ENTRIES_HEADER]: "1",
      "content-type": "application/json",
      traceparent: `00-${randomHex(16)}-${randomHex(8)}-01`,
    });
    if (askMergeAgain) headers.set("x-jig-merge-ask-again", "1");
    if (token !== undefined) headers.set("x-jig-csrf", token);
    return headers;
  }

  async #ask<N extends Route>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    capabilities: readonly string[],
    signal: AbortSignal,
    {
      csrfToken,
      sessionToken,
      onHeaders,
      askMergeAgain,
    }: ViewerReadOptions & { readonly sessionToken: string | undefined },
  ): Promise<Reply<N> & { viewPosition?: ReadPosition }> {
    const [timeoutMs, responseBytes] = limits[kind];
    const id = `r-${randomHex(16)}`;
    const token = csrfToken ?? sessionToken;
    const headers = this.#headers(kind, token, askMergeAgain);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let status: number | undefined;
    let answerHeaders: Headers | undefined;
    let asked = false;
    const client = createClient(
      this.#binding,
      { versions: [1], capabilities },
      async (wire) => {
        asked = true;
        const response = await this.#transport(wire, headers, deadline).catch(
          (error: unknown) => {
            throw error instanceof TypeError
              ? new Unreachable(error.message, { cause: error })
              : error;
          },
        );
        status = response.status;
        answerHeaders = response.headers;
        return boundedBody(response, responseBytes);
      },
      { listener: "auth" },
    );
    const request = { kind, v: 1, id, payload } as ViewerCalls[N]["request"];
    const result = await client.call(kind, request);
    deadline.throwIfAborted();
    const unauthorized = status === 401 || status === 403;
    if (!result.ok)
      throw unreadable(result, unauthorized, unauthorized || !asked);
    const answer = result.message;
    const unaddressed = answer.kind === "error" && !answer.replyTo;
    if (answer.replyTo !== id && !unaddressed)
      throw new ViewerError("invalid-reply");
    if (answer.kind === "error")
      // A refused change names its own reason and keeps the session.
      throw refusalOf(answer, unauthorized && csrfToken === undefined);
    if (status === undefined || status < 200 || status >= 300)
      throw new ViewerError(unauthorized ? "unauthorized" : "invalid-reply");
    if (answerHeaders) {
      this.#receiveProfile(kind, answerHeaders);
      onHeaders?.(answerHeaders);
    }
    return replyPosition<N>(answer as Reply<N>, answerHeaders);
  }
}

function replyPosition<N extends Route>(
  answer: Reply<N>,
  headers: Headers | undefined,
): Reply<N> & { viewPosition?: ReadPosition } {
  const position = headers && readPosition(headers);
  return (
    position ? { ...answer, viewPosition: position } : answer
  ) as Reply<N> & {
    viewPosition?: ReadPosition;
  };
}

function refusalReason(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  if (!("ok" in cause) || cause.ok !== false) return undefined;
  if (!("reason" in cause) || typeof cause.reason !== "string")
    return undefined;
  return cause.reason;
}

export function diagnosticDetail(error: unknown): string | undefined {
  // A refusal reason is fixed text except the JSON parser message, which
  // can echo the reply; keep only the route and fixed description.
  if (!(error instanceof ViewerError)) return undefined;
  const reason = refusalReason(error.cause);
  if (reason === undefined) return undefined;
  const parser = ": the message is not JSON";
  const at = reason.indexOf(parser);
  const safe = at === -1 ? reason : reason.slice(0, at + parser.length);
  return `${error.code}: ${safe}`;
}

export function diagnostic(error: unknown, fallback: string): string {
  // Keep reply bodies, request details and browser exception messages out
  // of diagnostics. A trace ID or failure class is safe to show.
  if (error instanceof ViewerError)
    return `${fallback} (${error.code})${error.traceId ? ` Trace ${error.traceId}.` : ""}`;
  if (error instanceof DOMException && error.name === "TimeoutError")
    return `${fallback} Request timed out.`;
  return error instanceof TypeError
    ? `${fallback} Connection failed.`
    : fallback;
}
