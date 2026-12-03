/** Resolve repositories to their GitHub App installation and use its quota and token for reads. */
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import { isRecord } from "../../shared/guards.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget-governor.ts";
import type { ValidatedBody } from "../../shared/outbound/cache.ts";
import { coalesce } from "../../shared/outbound/coalesce.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import { githubFetchTransport } from "../../shared/outbound/github-fetch.ts";
import type { CallRecord } from "../../shared/outbound/ledger.ts";
import { parseMs } from "../../shared/time.ts";
import type { OutboundOutcome, OutboundRequest } from "../core/outbound.ts";
import type { UnitContext } from "../core/unit.ts";

type Transport = ReturnType<typeof githubFetchTransport>;
interface Token {
  readonly token: string;
  readonly until: number;
}
const AUTH_TIMEOUT_MS = 10_000;
const MAX_HELD = 2_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_HELD_CHARS = 32 * 1024 * 1024;
const MAX_INSTALLATIONS = 2_000;
const EXPIRY_MARGIN_MS = 60_000;

interface InstallationsOptions {
  readonly app: Transport;
  readonly appId: number;
  readonly governor: BudgetGovernor;
  readonly record: (call: CallRecord) => void;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
}

function object(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch (error) {
    swallow(error, "GitHub installation answer did not parse");
    return null;
  }
}

export function githubInstallations(options: InstallationsOptions) {
  const installationByRepo = new Map<string, { id: number; until: number }>();
  const tokenByInstallation = new Map<number, Token>();
  const finding = new Map<string, Promise<unknown>>();
  const minting = new Map<number, Promise<unknown>>();
  const validators = new Map<string, ValidatedBody>();
  let heldChars = 0;
  function trimCache<Key, Value>(cache: Map<Key, Value>): void {
    while (cache.size >= MAX_INSTALLATIONS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) return;
      cache.delete(oldest);
    }
  }
  function forget(key: string): void {
    heldChars -= validators.get(key)?.body.length ?? 0;
    validators.delete(key);
  }
  function keep(key: string, etag: string, body: string, link?: string): void {
    forget(key);
    if (body.length > MAX_BODY_BYTES) return;
    while (
      validators.size >= MAX_HELD ||
      heldChars + body.length > MAX_HELD_CHARS
    ) {
      const oldest = validators.keys().next().value;
      if (oldest === undefined) break;
      forget(oldest);
    }
    validators.set(key, {
      etag,
      body,
      ...(link === undefined ? {} : { link }),
    });
    heldChars += body.length;
  }

  /**
   * Cancellation stops only this waiter. A shared lookup or mint has its own
   * deadline, so later waiters cannot prolong the credential call.
   */
  async function authenticate<Key, Value>(
    context: UnitContext,
    pending: Map<Key, Promise<unknown>>,
    key: Key,
    request: (auth: {
      signal: AbortSignal;
      deadlineAt: number;
    }) => Promise<OutboundOutcome<Value>>,
  ): Promise<OutboundOutcome<Value>> {
    const stopped = (): OutboundOutcome<Value> => ({
      ok: false,
      failure: outboundFailure(
        "unreachable",
        "the call ended while waiting for GitHub App authentication",
      ),
    });
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(Math.max(1, context.deadlineAt - options.now())),
    ]);
    if (signal.aborted || context.deadlineAt <= options.now()) return stopped();
    const found = coalesce(pending, key, () =>
      request({
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        deadlineAt: options.now() + AUTH_TIMEOUT_MS,
      }).finally(() => pending.delete(key)),
    );
    let onAbort: () => void = () => undefined;
    const cancelled = new Promise<OutboundOutcome<Value>>((resolve) => {
      onAbort = () => resolve(stopped());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([found, cancelled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function find(
    context: UnitContext,
    repository: string,
  ): Promise<OutboundOutcome<number>> {
    const cached = installationByRepo.get(repository);
    if (cached !== undefined && cached.until > options.now())
      return ok(cached.id);
    return authenticate(context, finding, repository, async (auth) => {
      const found = await options.app.rest({
        ...auth,
        repository,
        path: `/repos/${repository}/installation`,
        operation: "hub.installation.find",
      });
      if (!found.ok) return found;
      const id = object(found.value.body)?.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
        return {
          ok: false,
          failure: outboundFailure(
            "invalid",
            "GitHub's installation answer lacks an id",
          ),
        };
      trimCache(installationByRepo);
      installationByRepo.set(repository, {
        id,
        until: options.now() + EXPIRY_MARGIN_MS,
      });
      return ok(id);
    });
  }

  async function mint(
    context: UnitContext,
    repository: string,
    id: number,
  ): Promise<OutboundOutcome<Token>> {
    const cached = tokenByInstallation.get(id);
    if (cached !== undefined && cached.until > options.now() + EXPIRY_MARGIN_MS)
      return ok(cached);
    return authenticate(context, minting, id, async (auth) => {
      const minted = await options.app.rest({
        ...auth,
        repository,
        path: `/app/installations/${id}/access_tokens`,
        method: "POST",
        operation: "hub.installation.token",
      });
      if (!minted.ok) return minted;
      const body = object(minted.value.body);
      const until =
        typeof body?.expires_at === "string"
          ? parseMs(body.expires_at)
          : Number.NaN;
      if (
        typeof body?.token !== "string" ||
        body.token === "" ||
        !Number.isFinite(until) ||
        until <= options.now()
      )
        return {
          ok: false,
          failure: outboundFailure(
            "invalid",
            "GitHub's installation token answer lacks a token or expiry",
          ),
        };
      const token = { token: body.token, until };
      trimCache(tokenByInstallation);
      tokenByInstallation.set(id, token);
      return ok(token);
    });
  }

  return async function installationFor(
    context: UnitContext,
    request: OutboundRequest,
  ): Promise<OutboundOutcome<Transport>> {
    const repository = request.repository;
    if (repository === null)
      return {
        ok: false,
        failure: outboundFailure(
          "invalid",
          "no repository was given for an installation read",
        ),
      };
    const installed = await find(context, repository);
    if (!installed.ok) return installed;
    const id = installed.value;
    const access = await mint(context, repository, id);
    if (!access.ok) return access;
    const token = access.value.token;
    const credential = `github-app:${options.appId}:installation:${id}`;
    return {
      ok: true,
      value: githubFetchTransport({
        token: () => token,
        credential,
        governor: options.governor,
        record: options.record,
        caller: "hub",
        now: options.now,
        fetch: options.fetch,
        held: {
          get: (key) => validators.get(key) ?? null,
          set: (key, _request, etag, body, link) => keep(key, etag, body, link),
        },
      }),
    };
  };
}
