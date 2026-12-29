/**
 * The process adapter's outbound port for the hub's GitHub App: GitHub's
 * API over `fetch` (`shared/outbound/github-fetch.ts`), signed in as the
 * App itself with a JSON Web Token (JWT) made here from its private key
 * ([ADR-0021](../../../docs/adr/ADR-0021-outbound-calls-are-governed.md)).
 *
 * The token is RS256 over the App's id, issued 60 seconds in the past
 * against clock drift and expiring 9 minutes from now, inside GitHub's
 * 10-minute cap; a fresh one is made for each call. The key is a PEM file
 * the settings name, mode 0600 and the hub user's, read once when the
 * port is built. Calls are admitted against a budget store and recorded
 * in a cost ledger, both in the hub's database directory, which the
 * hub's container mounts read-write.
 */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  type BudgetGovernor,
  budgetGovernorWith,
} from "../../shared/outbound/budget-governor.ts";
import { sqliteBudgetStore } from "../../shared/outbound/budget.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import { appJwt } from "../../shared/outbound/github-app-jwt.ts";
import { githubFetchTransport } from "../../shared/outbound/github-fetch.ts";
import { type CallRecord, recordCall } from "../../shared/outbound/ledger.ts";
import { isRecord } from "../../shared/guards.ts";
import { linkNext } from "../../shared/outbound/paging.ts";
import { currentMs } from "../../shared/time.ts";
import {
  INSTALLATION_OWNER_OPERATION,
  installationId,
} from "../core/github-owners.ts";
import type {
  OutboundAnswer,
  OutboundOutcome,
  OutboundPort,
  OutboundRequest,
} from "../core/outbound.ts";
import type { UnitContext } from "../core/unit.ts";
import { githubInstallations } from "./github-installation.ts";
import { exposure, type GithubAppSettings, type Identity } from "./settings.ts";

/** GitHub's REST API. */
const API = "https://api.github.com";
/** The budget store and cost ledger file, in the database directory. */
const BUDGET_FILE = "outbound.sqlite";

export { appJwt } from "../../shared/outbound/github-app-jwt.ts";

/** Reads the App's private key, refusing a file another user can read. */
function readAppKey(
  path: string,
  identity: Pick<Identity, "uid">,
  stat: (path: string) => { mode: number; uid: number } = lstatSync,
): Outcome<KeyObject, "unreadable" | "exposed" | "invalid"> {
  const found = attempt("unreadable", `cannot read the App's key ${path}`, () =>
    stat(path),
  );
  if (!found.ok) return found;
  const exposed = exposure(found.value, identity, 0o600);
  if (exposed !== null)
    return failed("exposed", `the App's key ${path}: ${exposed}`);
  const text = attempt("unreadable", `cannot read the App's key ${path}`, () =>
    readFileSync(path, "utf8"),
  );
  if (!text.ok) return text;
  return attempt("invalid", `${path} holds no private key in PEM`, () =>
    createPrivateKey(text.value),
  );
}

export interface AppOutboundOptions {
  readonly app: GithubAppSettings;
  readonly identity: Pick<Identity, "uid">;
  /** The database directory, where the budget store and ledger are kept. */
  readonly database: string;
  readonly listener?: boolean;
  readonly owners?: readonly string[];
  /** For a test: the key, the fetch, the budget and the ledger. */
  readonly key?: KeyObject;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly governor?: BudgetGovernor;
  readonly record?: (call: CallRecord) => void;
  readonly now?: () => number;
}

/**
 * A path under the API's root for the next page `Link` names; null on the
 * last page, which names none. A next page it names that is no URL, or
 * one outside the API, cannot be followed, which fails the call rather
 * than reading as the last page.
 */
function nextPath(headers: Headers): Outcome<string | null, "invalid"> {
  const url = linkNext(headers);
  if (url === null) return ok(null);
  if (!URL.canParse(url))
    return failed("invalid", "GitHub's next-page link is not a URL");
  const at = new URL(url);
  return at.origin === API
    ? ok(`${at.pathname}${at.search}`)
    : failed(
        "invalid",
        `GitHub's next-page link points outside its API, at ${at.origin}`,
      );
}

/** GitHub's App delivery log uses numeric ids that can exceed JavaScript's safe integer range. */
function parseDeliveryLog(text: string): unknown {
  return JSON.parse(
    text,
    (key, value: unknown, context?: { source: string }) =>
      key === "id" &&
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context !== undefined &&
      /^[1-9]\d*$/.test(context.source)
        ? context.source
        : value,
  );
}

/** The answer's body as JSON; an empty body is null. */
function parsed(
  text: string,
  deliveryLog: boolean,
): Outcome<unknown, "invalid"> {
  if (text.trim() === "") return ok(null);
  return attempt("invalid", "GitHub's answer is not JSON", (): unknown =>
    deliveryLog ? parseDeliveryLog(text) : JSON.parse(text),
  );
}

async function graph(
  transport: ReturnType<typeof githubFetchTransport>,
  call: Pick<UnitContext, "signal" | "deadlineAt"> & {
    operation: string;
    repository: string | null;
  },
  request: OutboundRequest,
): Promise<OutboundOutcome<OutboundAnswer>> {
  const document = request.body;
  if (
    !request.read ||
    request.method !== "POST" ||
    !isRecord(document) ||
    typeof document.query !== "string" ||
    !/^\s*query\b/.test(document.query) ||
    (document.variables !== undefined && !isRecord(document.variables))
  )
    return {
      ok: false,
      failure: outboundFailure("invalid", "no GitHub GraphQL query was given"),
    };
  const answered = await transport.graphql({
    ...call,
    query: document.query,
    ...(document.variables === undefined
      ? {}
      : { variables: document.variables }),
  });
  return answered.ok
    ? ok({ status: 200, body: answered.value, notModified: false })
    : answered;
}

function readOwnerRequest(
  installations: ReturnType<typeof githubInstallations>,
  context: UnitContext,
  request: OutboundRequest,
): Promise<OutboundOutcome<OutboundAnswer>> {
  const match = /^\/app\/installations\/([1-9]\d*)$/.exec(request.path);
  const id = installationId(Number(match?.[1]));
  return id === undefined || request.method !== "GET"
    ? Promise.resolve({
        ok: false,
        failure: outboundFailure(
          "invalid",
          "no installation id was given for an owner read",
        ),
      })
    : installations.readOwner(context, id);
}

async function rest(
  transport: ReturnType<typeof githubFetchTransport>,
  call: Pick<UnitContext, "signal" | "deadlineAt"> & {
    operation: string;
    repository: string | null;
  },
  request: OutboundRequest,
): Promise<OutboundOutcome<OutboundAnswer>> {
  const answered = await transport.rest({
    ...call,
    method: request.method,
    path: request.path,
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(request.conditional === undefined
      ? {}
      : { conditional: request.conditional }),
  });
  if (!answered.ok) return answered;
  const body = parsed(
    answered.value.body,
    request.method === "GET" &&
      request.path.split("?", 1)[0] === "/app/hook/deliveries",
  );
  if (!body.ok)
    return {
      ok: false,
      failure: outboundFailure("invalid", body.failure.reason),
    };
  const next = nextPath(answered.value.headers);
  if (!next.ok)
    return {
      ok: false,
      failure: outboundFailure("invalid", next.failure.reason),
    };
  return ok({
    status: answered.value.status,
    body: body.value,
    notModified: answered.value.notModified,
    next: next.value,
  });
}

/**
 * The outbound port for the App; a key that cannot be read fails every
 * call `unauthorized` with the reason, rather than failing the hub's start.
 */
export function githubAppOutbound(options: AppOutboundOptions): OutboundPort {
  const now = options.now ?? currentMs;
  const key =
    options.key === undefined
      ? readAppKey(options.app.privateKey, options.identity)
      : ok(options.key);
  const ledger = join(options.database, BUDGET_FILE);
  const fetchApi = options.fetch ?? ((url, init) => fetch(url, init));
  const governor =
    options.governor ??
    budgetGovernorWith(
      sqliteBudgetStore(ledger, options.listener ? 0 : undefined),
      {
        share: () => 0.95,
      },
    );
  const record =
    options.record ?? ((call) => recordCall({ ...call, path: ledger }));
  const transport = githubFetchTransport({
    fetch: fetchApi,
    baseUrl: API,
    token: () => (key.ok ? appJwt(options.app.id, key.value, now()) : null),
    credential: `github-app:${options.app.id}`,
    record,
    governor,
    caller: "hub",
    now,
  });
  const installations = githubInstallations({
    app: transport,
    appId: options.app.id,
    ...(options.owners === undefined ? {} : { owners: options.owners }),
    governor,
    record,
    fetch: fetchApi,
    now,
  });
  return {
    call: async (context, request) => {
      if (!key.ok)
        return {
          ok: false,
          failure: outboundFailure("unauthorized", key.failure.reason),
        };
      if (request.system !== "github")
        return {
          ok: false,
          failure: outboundFailure(
            "invalid",
            `the App's transport reaches GitHub only, not ${request.system}`,
          ),
        };
      if (request.operation === INSTALLATION_OWNER_OPERATION)
        return readOwnerRequest(installations, context, request);
      const call = {
        signal: context.signal,
        deadlineAt: context.deadlineAt,
        operation: request.operation,
        repository: request.repository,
      };
      // App delivery redrive and inventory probes use the App's JWT.
      // Repository world reads use the installation that can see the repo.
      const credential =
        request.conditional === true ||
        request.path === "/graphql" ||
        (options.owners !== undefined && request.repository !== null)
          ? await installations.forRepository(context, request)
          : ok(transport);
      if (!credential.ok) return credential;
      if (request.path === "/graphql")
        return graph(credential.value, call, request);
      return rest(credential.value, call, request);
    },
  };
}
