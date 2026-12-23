/**
 * The Linear transport of a host that configures a Linear application
 * (`issue_tracker.linear.app`) beside its personal key: each call goes on
 * the credential `linear-credential-routes.ts` names for its operation.
 *
 * A personal call goes through the personal transport unchanged. An
 * application call goes through an HTTPS transport that sends the
 * application's token (`linear-app-token.ts`) as `Bearer`, under the
 * application's own ledger key and allowances, through the same budget,
 * deadline, retry and hold as every Linear call. It falls back to the
 * personal key, for that call only, when:
 *
 * - the configured team is not visible to the application (it sees public
 *   teams only): checked once on the application token, recorded in the
 *   cache with the time, and checked again after `TEAM_RECHECK_MS`; a new
 *   or changed record prints one note, so the fallback is never silent and
 *   is said once, not on every tick;
 * - no token can be obtained (the request failed, a reference did not
 *   resolve, the cache could not be locked or written), or Linear refuses a
 *   token obtained again after it refused the first: one note per reason per
 *   process, never the secret, and the application is not asked again for
 *   `FAILURE_HOLD_MS`; any other error the application path throws that is
 *   not Linear's answer falls back the same way, since a local fault of the
 *   application's path must never fail a read the personal key can make;
 * - the application answers `not-found`, or `FORBIDDEN` for the entity: an
 *   entity of a team it cannot see, reached from the configured one, is read
 *   as the personal key reads it. A `FORBIDDEN` is said once per process,
 *   since an application refused on every read is a fault to know of.
 *
 * Only HTTP 401 or GraphQL `AUTHENTICATION_ERROR` is a refused token: a
 * `FORBIDDEN` on one entity neither obtains a new token nor holds the
 * application off.
 *
 * A rate-limited application credential fails as any spent credential does
 * (`TrackerRateLimited`): its reads never move onto the person's allowance.
 * A transport built without a team keeps every call on the personal key.
 */

import { log } from "../../../../../plugin/shared/log.ts";
import {
  type BudgetGovernor,
  defaultGovernor,
  TrackerRateLimited,
} from "../../../../../plugin/shared/outbound/budget.ts";
import type { CallRecord } from "../../../../../plugin/shared/outbound/ledger.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  APP_ALLOWANCES,
  type AppToken,
  type AppTokenSource,
  appTokenDir,
  appTokenSource,
  FAILURE_HOLD_MS,
  type ReferenceResolver,
  TEAM_RECHECK_MS,
} from "./linear-app-token.ts";
import {
  credentialRoute,
  TEAM_VISIBLE_OPERATION,
} from "./linear-credential-routes.ts";
import type { LinearAppSettings } from "../../../../../plugin/shared/tracker/linear-settings.ts";
import {
  abortedError,
  defaultTransport,
  dispatchCredential,
  dispatchPersistent,
  dispatchTagged,
  httpTransport,
  LinearApiError,
  type LinearTransport,
  resolveLinearToken,
} from "./linear-transport.ts";
import { sharedRead } from "./shared-read.ts";

/** Whether the application token can see a team: any node is a yes. */
const TEAM_VISIBLE_QUERY = `
query ${TEAM_VISIBLE_OPERATION}($key: String!) {
  teams(filter: { key: { eq: $key } }, first: 1) { nodes { id } }
}`;

export interface RoutedOptions {
  /** The personal key's transport (or the command-line client's). */
  readonly personal: LinearTransport;
  readonly source: AppTokenSource;
  /** The configured team; `null` keeps every call on the personal key. */
  readonly team: string | null;
  /** The transport that sends with an application token. */
  readonly application: (token: AppToken) => LinearTransport;
  /** Where a fallback is said; standard error when absent. */
  readonly note?: (line: string) => void;
  readonly clock?: () => number;
}

/** An application call's data, or why this call goes on the personal key (`null`: nothing to say). */
type AppAnswer = { data: unknown } | { fallback: string | null; key: string };

/** Linear refused the token itself: HTTP 401, or GraphQL `AUTHENTICATION_ERROR`. */
const refusedToken = (err: unknown): err is LinearApiError =>
  err instanceof LinearApiError &&
  !err.noCredential &&
  (err.status === 401 || err.authentication);

/** The application may not read what was asked (absent to it, or `FORBIDDEN`), while its token stands. */
const unseen = (err: unknown): LinearApiError | null =>
  err instanceof LinearApiError &&
  (err.notFound || (err.code === "unauthorized" && !refusedToken(err)))
    ? err
    : null;

/** An error that is not Linear's answer (nor a spent allowance, which stays the application's own). */
const localFault = (err: unknown): boolean =>
  !(err instanceof LinearApiError) && !(err instanceof TrackerRateLimited);

function checkCancellation(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortedError(signal);
}

const message = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** The transport that routes each call by its operation's credential. */
export function routedTransport(options: RoutedOptions): LinearTransport {
  const { personal, source, team } = options;
  const clock = options.clock ?? currentMs;
  const note = options.note ?? ((line: string) => log.warn(line));
  const said = new Set<string>();
  const say = (key: string, line: string | null) => {
    if (line === null || said.has(key)) return;
    said.add(key);
    note(line);
  };
  const byToken = new Map<string, LinearTransport>();
  const appTransport = (token: AppToken): LinearTransport => {
    let transport = byToken.get(token.token);
    if (transport === undefined) {
      byToken.clear();
      transport = options.application(token);
      byToken.set(token.token, transport);
    }
    return transport;
  };

  // Tokens Linear keeps refusing are not obtained again for every call.
  let refusedUntil = 0;
  const tokenFallback = (reason: string): AppAnswer => ({
    fallback: `Linear: the application token cannot be used (${reason}); its reads go on the personal key for now`,
    key: `token:${reason}`,
  });

  /** Send on the application token; a refused token is obtained again once and the call sent once more. */
  async function sendApp(
    query: string,
    variables: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<AppAnswer> {
    let refused: string | undefined;
    let refusal = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await source.token(refused, signal);
      checkCancellation(signal);
      if (!token.ok) return tokenFallback(token.failure.reason);
      try {
        return {
          data: await appTransport(token.value)(query, variables, signal),
        };
      } catch (err) {
        if (!refusedToken(err)) throw err;
        refused = token.value.token;
        refusal = err.message;
      }
    }
    refusedUntil = clock() + FAILURE_HOLD_MS;
    return {
      ...tokenFallback("Linear refused a newly obtained token too"),
      fallback: `Linear: the application token cannot be used (Linear refused a newly obtained token too: ${refusal}); its reads go on the personal key for now`,
    };
  }

  let visibility: {
    at: number;
    read: (signal?: AbortSignal) => Promise<boolean | null>;
  } | null = null;

  /** Whether the configured team is visible to the application; `null` when that could not be learned this time. */
  async function checkTeam(
    key: string,
    signal: AbortSignal,
  ): Promise<boolean | null> {
    const answer = await sendApp(TEAM_VISIBLE_QUERY, { key }, signal);
    signal.throwIfAborted();
    if (!("data" in answer)) {
      say(answer.key, answer.fallback);
      return null;
    }
    const count = teamNodes(answer.data);
    // An answer holding no team list says nothing about visibility.
    if (count === null) {
      say(
        "team-unreadable",
        `Linear: the team visibility answer for ${key} held no team list; its reads go on the personal key for now`,
      );
      return null;
    }
    const visible = count > 0;
    const { change, written } = await source.recordTeam(key, visible, signal);
    signal.throwIfAborted();
    const finding = visible
      ? `Linear: team ${key} is visible to the application; its reads go on the application token`
      : `Linear: team ${key} is not visible to the application (an application sees public teams only); its reads go on the personal key`;
    if (!written)
      say(
        "team-unwritten",
        `${finding} (the record could not be written to the application's cache, so the next process checks again)`,
      );
    else if (change !== "same") note(finding);
    return visible;
  }

  function teamVisible(signal: AbortSignal | undefined) {
    const key = team;
    if (key === null) return Promise.resolve(false);
    const now = clock();
    if (visibility === null || now - visibility.at >= TEAM_RECHECK_MS) {
      const held = {
        at: now,
        read: sharedRead(async (own) => {
          const known = source.team(key);
          const started = clock();
          // A cached record keeps its original expiry.
          if (known !== null && started - known.checkedAt < TEAM_RECHECK_MS) {
            held.at = known.checkedAt;
            return known.visible;
          }
          held.at = started;
          const visible = await checkTeam(key, own);
          if (visible === null)
            held.at = clock() - TEAM_RECHECK_MS + FAILURE_HOLD_MS;
          return visible;
        }, abortedError),
      };
      visibility = held;
    }
    return visibility.read(signal);
  }

  /** The application path's answer; Linear's own failures thrown, a local fault a fallback. */
  async function sendRouted(
    query: string,
    variables: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<AppAnswer> {
    try {
      const visible = await teamVisible(signal);
      checkCancellation(signal);
      if (visible !== true) return { fallback: null, key: "team" };
      return await sendApp(query, variables, signal);
    } catch (err) {
      if (signal?.aborted === true) throw err;
      const entityError = unseen(err);
      if (entityError !== null) {
        // An absent entity is ordinary; a refusal is said once, so an application that is
        // refused on every read does not double the personal key's traffic unseen.
        return {
          fallback: !entityError.notFound
            ? "Linear: the application is not allowed to read an entity it asked for (FORBIDDEN); such reads go on the personal key, and if every read is refused its access may have been revoked"
            : null,
          key: "unseen",
        };
      }
      if (localFault(err)) return tokenFallback(message(err));
      throw err;
    }
  }

  const routed: LinearTransport = async (query, variables, signal) => {
    checkCancellation(signal);
    if (credentialRoute(query) !== "application" || clock() < refusedUntil)
      return personal(query, variables, signal);
    const answer = await sendRouted(query, variables, signal);
    checkCancellation(signal);
    if ("data" in answer) return answer.data;
    say(answer.key, answer.fallback);
    return personal(query, variables, signal);
  };
  return dispatchTagged(
    routed,
    dispatchCredential(personal),
    dispatchPersistent(personal),
  );
}

/** How many teams a visibility answer holds; `null` when it carries no team list. */
function teamNodes(data: unknown): number | null {
  const teams =
    typeof data === "object" && data !== null
      ? (data as { teams?: { nodes?: unknown } }).teams
      : undefined;
  return Array.isArray(teams?.nodes) ? teams.nodes.length : null;
}

/**
 * Resolve a credential reference through the machine file's
 * `credential_command`, as provider accounts' references are. Loaded only
 * when a token must be obtained.
 */
function machineResolver(
  env: Record<string, string | undefined>,
  root?: string,
): ReferenceResolver {
  return async (reference, signal) => {
    const [{ machineFilePath, readMachineFile }, provider, credentialEnv] =
      await Promise.all([
        import("../machine-file/config.ts"),
        import("../machine-file/provider-credential.ts"),
        import("../machine-file/credential-env.ts"),
      ]);
    const machine = readMachineFile(machineFilePath(env));
    if (!machine.ok) return machine;
    if (machine.value === null)
      return {
        ok: false,
        failure: {
          code: "credential-command",
          reason: `no machine file (${machineFilePath(env)}) names a credential_command`,
        },
      };
    return provider.resolveCredential(
      machine.value.credentials,
      reference,
      credentialEnv.credentialEnvOf(machine.value, env),
      // The repository's checkout is untrusted: the command is not looked up in it.
      root,
      signal,
    );
  };
}

/** Whether the process has a personal Linear credential: a key, or the command-line client. */
function hasPersonalCredential(env: Record<string, string | undefined>) {
  return (
    resolveLinearToken(env) !== null ||
    Bun.which("linear", { PATH: env.PATH ?? "" }) !== null
  );
}

export interface ConfiguredOptions {
  readonly team: string | null;
  /** The repository's root, whose checkout the credential command is never looked up in; the working directory when absent. */
  readonly root?: string;
  readonly app: LinearAppSettings | null;
  readonly env?: Record<string, string | undefined>;
  readonly governor?: BudgetGovernor;
  readonly fetchImpl?: typeof fetch;
}

/**
 * The Linear transport a repository's configuration asks for: the
 * environment's personal transport (`defaultTransport`), routed beside a
 * Linear application when `app` is configured, a team is named and a
 * personal credential exists; the personal transport alone otherwise.
 */
export function configuredTransport(
  options: ConfiguredOptions,
): LinearTransport {
  const env = options.env ?? process.env;
  const governor = options.governor ?? defaultGovernor();
  const fetchImpl = options.fetchImpl ?? fetch;
  const personal = defaultTransport(env, governor, fetchImpl);
  const { app, team } = options;
  if (app === null || team === null || !hasPersonalCredential(env))
    return personal;
  return routedTransport({
    personal,
    team,
    source: appTokenSource({
      settings: app,
      dir: appTokenDir(env),
      resolve: machineResolver(env, options.root),
      fetchImpl,
    }),
    application: applicationTransport(fetchImpl, governor),
  });
}

/**
 * The HTTPS transport an application token is sent with: as `Bearer`,
 * under the application's ledger key and its own allowances, through
 * `governor` as every Linear call is.
 */
export function applicationTransport(
  fetchImpl: typeof fetch,
  governor: BudgetGovernor | undefined,
  record?: (event: CallRecord) => void,
): (token: AppToken) => LinearTransport {
  return (token) =>
    httpTransport(token.token, fetchImpl, governor, {
      authorization: `Bearer ${token.token}`,
      credential: token.credential,
      allowances: APP_ALLOWANCES,
      ...(record === undefined ? {} : { record }),
    });
}
