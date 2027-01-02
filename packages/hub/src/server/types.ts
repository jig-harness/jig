import type { Server as NetServer } from "node:net";
import type { KeyObject } from "node:crypto";
import type { ViewerSession } from "../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import type { RecoveryCheckpoint } from "../recovery-log/port.ts";
import type { RefusalCode, WebhookCheck } from "./refusal.ts";
import type { Failure, Outcome } from "./outcome.ts";
import type { WebhookSource } from "./webhook-events.ts";

type Awaitable<T> = T | Promise<T>;

export type HubListener = "host" | "webhooks" | "feed" | "auth";
export type HubAuthMode = "front" | "hub" | "both";

export type HubStartupFailureCode =
  | "package-incompatible"
  | "schema-incompatible"
  | "recovery-unsafe"
  | "invalid-configuration"
  | "listener-bind-failed"
  | "listener-close-failed"
  | "internal-defect";

export type HubStartupOutcome = Outcome<
  RunningHub,
  Failure<HubStartupFailureCode>
>;
export type HubStopOutcome = Outcome<void, Failure<"listener-close-failed">>;

export interface HubDefect {
  readonly phase: "startup" | "request" | "clock";
  readonly listener?: HubListener;
  readonly traceId?: string;
  readonly cause: unknown;
}

export type HubAddress =
  | {
      readonly hostname: string;
      readonly port: number;
    }
  | {
      /** A Unix socket in a directory only the Hub's account can enter. */
      readonly path: string;
    };

export interface HubStartupEvidence {
  /** Digest of the verified release manifest for the tested package set. */
  readonly expectedManifestDigest: string;
  /** Approved digest from the release manifest. */
  readonly expectedPackageDigest: string;
  /** Digest measured on the installed artifact by the supervisor. */
  readonly packageDigest: string;
  readonly schemaVersion: number;
  /** Local checkpoint and verified independent head for the serving position. */
  readonly recovery: {
    readonly local: RecoveryCheckpoint;
    readonly anchor: RecoveryCheckpoint;
    readonly recoveryEpoch: number;
    /** The recovery quarantine's deadline, or null when there is none. It
     * decides alone only for a Hub without a recovered authority to ask. */
    readonly quarantineEndsAtMs: number | null;
  };
  /** Peer package digests admitted by the same release manifest. */
  readonly compatiblePackageDigests?: readonly string[];
}

export interface HostCredential {
  readonly instanceId: string;
  readonly publicKey: KeyObject;
  readonly incarnation: string;
  readonly audience: "host" | "integration";
  readonly state?: "active" | "revoked" | "suspended";
  readonly expiresAtMs?: number;
}

export interface HostNonce {
  readonly instanceId: string;
  readonly credentialId: string;
  readonly recoveryEpoch: number;
  readonly nonce: string;
  readonly retainUntilAtMs: number;
}

export interface ViewerPrincipal {
  readonly instanceId: string;
  readonly id: string;
  readonly capabilities: readonly string[];
  /** The expected synchronizer token for a verified front or browser session. */
  readonly csrfToken?: string;
  /** What the operation handlers need to know of the verified viewer. */
  readonly session?: ViewerSession;
}

export type { WebhookSource };

/** One refused webhook request, without its contents. `event` is the known
 * kind the source's unsigned event header names, `other` or `unknown`. */
export interface WebhookRefusal {
  readonly code: RefusalCode;
  readonly status: number;
  readonly source: WebhookSource | "unknown";
  readonly event: string;
  readonly check: WebhookCheck;
}

export type HubPrincipal =
  | {
      readonly kind: "host";
      readonly credentialId: string;
      readonly incarnation: string;
      readonly authorityGeneration: number;
      readonly audience: "host" | "integration";
    }
  | {
      readonly kind: "front" | "session" | "bearer";
      readonly id: string;
      readonly capabilities: readonly string[];
      readonly session?: ViewerSession;
    }
  | { readonly kind: "webhook"; readonly source: WebhookSource }
  | { readonly kind: "challenge" }
  /** A browser on a sign-in route, before anybody knows whose it is. */
  | { readonly kind: "anonymous" };

export interface HubRequestDeadline {
  /** Absolute deadline in epoch milliseconds for the whole request. */
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  /** Also tells what `signal` cannot yet, because the thread was held up. */
  readonly passed: () => boolean;
}

export interface HubRateLimitRequest extends HubRequestDeadline {
  readonly instanceId: string;
  readonly listener: HubListener;
  readonly method: string;
  readonly path: string;
  readonly remoteAddress: string;
  readonly principal: HubPrincipal;
}

/** An ingress hook should stop promptly when its request expires or disconnects. */
type IngressHook<Input, Result> = (
  input: Input,
  signal: AbortSignal,
  deadlineAtMs: number,
) => Awaitable<Result>;

export interface HubAuth {
  readonly credential?: IngressHook<
    {
      readonly instanceId: string;
      readonly credentialId: string;
      readonly path: string;
    },
    HostCredential | undefined
  >;
  /** Atomically records a nonce durably until retainUntilAtMs, inclusive. */
  readonly recordNonce?: IngressHook<
    HostNonce,
    "recorded" | "reused" | "unavailable"
  >;
  readonly front?: IngressHook<
    {
      readonly instanceId: string;
      readonly secret: string;
      /** The identity the front verified, from `X-Jig-Viewer`. */
      readonly identity: string | null;
    },
    ViewerPrincipal | undefined
  >;
  readonly bearer?: IngressHook<
    {
      readonly instanceId: string;
      readonly token: string;
      readonly path: string;
    },
    ViewerPrincipal | undefined
  >;
  readonly session?: IngressHook<
    {
      readonly instanceId: string;
      readonly token: string;
      readonly path: string;
    },
    ViewerPrincipal | undefined
  >;
  /** Verifies the enrollment poll token or the challenge-bound redemption proof. */
  readonly enrollment?: IngressHook<
    {
      readonly instanceId: string;
      readonly recoveryEpoch: number;
      readonly path: "/v1/join-status" | "/v1/join-redeem";
      readonly message: unknown;
    },
    boolean
  >;
  /** Authenticates source credentials over the exact bytes before JSON decoding. */
  readonly webhook?: IngressHook<
    {
      readonly instanceId: string;
      readonly source: WebhookSource;
      readonly headers: Headers;
      readonly body: Uint8Array;
    },
    boolean
  >;
  /** Supplies a retry delay in milliseconds when the authenticated caller exceeds its quota. */
  readonly rateLimit?: (
    request: HubRateLimitRequest,
  ) => Awaitable<number | undefined>;
}

export interface HubRequest extends HubRateLimitRequest {
  readonly computerBrowser?: boolean;
  readonly workTiming?: boolean;
  readonly workRunFacts?: boolean;
  readonly workAttemptContact?: boolean;
  readonly attemptDecline?: boolean;
  readonly pausedLane?: boolean;
  readonly followupWrites?: boolean;
  readonly roundReads?: boolean;
  /** Asks for the median cycle time beside Health's daily totals. */
  readonly cycleMedian?: boolean;
  readonly reviewOpenComments?: boolean;
  readonly partialHostMetrics?: boolean;
  readonly workRounds?: boolean;
  readonly workChangeAreas?: boolean;
  /** Asks whether a pull request was opened outside the Hub, and since when it
   * is ready to merge. */
  readonly pullStanding?: boolean;
  readonly workIdentity?: boolean;
  readonly workParentRef?: boolean;
  readonly workOutside?: boolean;
  readonly activeWork?: boolean;
  /** Asks where the viewer may act, when that is not wherever they read. */
  readonly operateRepositories?: boolean;
  /** Asks which login is the viewer's at each repository owner. */
  readonly reviewLogins?: boolean;
  /** The client takes a whole Inbox in place of the one it has. */
  readonly inboxReplaced?: boolean;
  readonly repoIcons?: boolean;
  readonly hostCapacityReason?: boolean;
  readonly accountReasons?: boolean;
  readonly accountDetails?: boolean;
  readonly accountWindowDuration?: boolean;
  readonly workRanOn?: boolean;
  readonly hubQuestions?: boolean;
  readonly tokenRenewals?: boolean;
  /** Asks which tokens are for an agent, and what they may do with topics. */
  readonly tokenAgent?: boolean;
  /** The page knows the notices about questions from topics. */
  readonly questionNotices?: boolean;
  /** The page shows an answer that an agent reported as such. */
  readonly reportedAnswers?: boolean;
  /** The command knows tasks, and reads what happened to them. */
  readonly tasks?: boolean;
  /** The caller can say that an entry of a topic was left out. */
  readonly newerEntries?: boolean;
  /** Asks for the refused webhooks of the last hour in Health. */
  readonly webhookRefusals?: boolean;
  readonly reviewerHealth?: boolean;
  /** Asks for how the reads of each source are in Health. */
  readonly sourceReads?: boolean;
  readonly mergeWaitReason?: boolean;
  /** Asks for the failed checks and unread facts a merge control names. */
  readonly mergeBlockers?: boolean;
  /** Asks for the open findings too, which came after the other names. */
  readonly mergeFindings?: boolean;
  readonly askMergeAgain?: boolean;
  /** Asks for the names that a press brings back, so that it acts on what was
   * shown. */
  readonly shownOccurrence?: boolean;
  /** Asks for the text of a write whose outcome nobody saw. */
  readonly writeText?: boolean;
  readonly query: string;
  /** On a sign-in route only: the browser's own cookies, unchecked. */
  readonly cookies?: {
    readonly flow?: string | undefined;
    readonly session?: string | undefined;
  };
  readonly recoveryEpoch: number;
  /** The delivery ID a webhook source put in a header. No signature covers it,
   * so it only helps to find a delivery and never identifies one. */
  readonly deliveryHint?: string;
  /** The event kind a webhook's unsigned header names: a known kind, `other`
   * or `unknown`. */
  readonly webhookEvent?: string;
  readonly message: unknown;
  readonly rawBody: Uint8Array;
}

export interface HubReply {
  readonly status: number;
  readonly message: unknown;
  readonly activeWork?: "1" | "current";
  readonly viewPosition?: string;
  /** The grant a host's reply rests on. The reply is signed only while it
   * holds. */
  readonly grant?: {
    readonly hostId: string;
    readonly boot: string;
    readonly grantRevision: number;
  };
  /** Result of the pickup label step after a Linear dispatch. */
  readonly linearPickupLabel?: "confirmed" | "unconfirmed";
  /** The pull requests that a dispatch went past without knowing whether they
   * close the issue, in words. */
  readonly unreadPulls?: string;
  /** Tell the browser to drop its session cookie. */
  readonly clearSession?: true;
  /** A page or a redirect for the browser, sent as it is and in place of the
   * message. */
  readonly page?: {
    readonly headers: Readonly<Record<string, string>>;
    readonly cookies: readonly string[];
    readonly body: string;
  };
}

export type HubHandler = (request: HubRequest) => Awaitable<HubReply>;
export type HubHandlers = Partial<
  Record<HubListener, Readonly<Record<string, HubHandler>>>
>;

/** Capacities for authenticated execution lanes, and the busy retry delay. */
export interface HubLanes {
  readonly normal?: number;
  readonly feed?: number;
  readonly viewer?: number;
  readonly renew?: number;
  readonly ack?: number;
  readonly effect?: number;
  readonly result?: number;
  readonly challenge?: number;
  readonly webhooks?: number;
  readonly signIn?: number;
  readonly retryMs?: number;
}

export interface HubOptions {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly startup: HubStartupEvidence;
  readonly listeners: Readonly<
    Record<Exclude<HubListener, "auth">, HubAddress>
  > & {
    readonly auth?: HubAddress;
  };
  /** Verified browser files keyed by absolute URL path. Enables local readiness. */
  readonly relay?: ReadonlyMap<string, Uint8Array>;
  /** When false, `/sw.js` serves a self-unregistering kill-switch worker. */
  readonly serviceWorker?: boolean | undefined;
  /** Sockets already listening on each address. The Hub takes them over
   * instead of binding, and closes them when it stops. */
  readonly reservations?: Readonly<Partial<Record<HubListener, NetServer>>>;
  readonly authMode?: HubAuthMode;
  readonly dashboardOrigin?: string;
  /** Public scheme for the signed authority when a dedicated proxy terminates TLS. */
  readonly hostScheme?: "http" | "https";
  readonly signingKey: KeyObject;
  /** Why the Hub decides nothing, while a failure has paused it. */
  readonly paused?: () => PauseReport | undefined;
  /** Fence host reply signing with the recovered authority for this instance. */
  readonly authority?: Pick<
    RecoveredHubStorage,
    | "claimOwnerLive"
    | "fence"
    | "quarantine"
    | "ready"
    | "sign"
    | "signAdmission"
    | "signReservation"
  > &
    Partial<Pick<RecoveredHubStorage, "isWriting" | "serving">>;
  readonly auth?: HubAuth;
  readonly handlers?: HubHandlers;
  readonly lanes?: HubLanes;
  readonly now?: () => number;
  /** Told of each refused webhook request, including before admission. A
   * connection that ends without a request is no refusal. */
  readonly onWebhookRefusal?: (refusal: WebhookRefusal) => void;
  /** Receives original errors through the supervisor's private diagnostic channel. */
  readonly onDefect?: (event: HubDefect) => Awaitable<void>;
}

/** A pause of the Hub, for its operator's log and for the dashboard. */
export interface PauseReport {
  readonly sinceMs: number;
  /** One closed word: what paused it, or what it meets since for `repair`. */
  readonly cause: string;
  /** What ends it: the Hub itself, the Hub once a disk has room again or a
   * person has repaired a fault that lasts, or a person who looks and starts
   * it again. */
  readonly needs: "nothing" | "room" | "repair" | "restart";
}

export interface RunningHub {
  readonly listeners: Readonly<Record<Exclude<HubListener, "auth">, URL>> & {
    readonly auth?: URL;
  };
  /** Stop accepting now, then force remaining connections closed after drainMs. */
  stop(drainMs?: number): Promise<HubStopOutcome>;
}
