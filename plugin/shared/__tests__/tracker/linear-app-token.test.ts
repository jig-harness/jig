import { afterEach, describe, expect, it } from "bun:test";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileLockPath, withFileLock } from "../../file-lock.ts";
import { guarded, holdUnanswered, stopHolding } from "../../outbound/hold.ts";
import type { CallRecord } from "../../outbound/ledger.ts";
import { failed, ok } from "../../outcome.ts";
import {
  appCacheFile,
  appCredential,
  appTokenSource,
  LINEAR_TOKEN_URL,
  renewalMarginMs,
  TOKEN_OPERATION,
} from "../../../../packages/harness/src/shared/tracker/linear-app-token.ts";
import type { LinearAppSettings } from "../../tracker/linear-settings.ts";

const SETTINGS: LinearAppSettings = {
  clientId: "op://vault/linear-app/client-id",
  clientSecret: "op://vault/linear-app/client-secret",
};
const CLIENT_ID = "client-id-0123456789";
const SECRET = "client-secret-abcdefghijklmnop";
const DAY = 86_400_000;
const THIRTY_DAYS_S = 30 * 24 * 3600;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "linear-app-token-"));
  dirs.push(dir);
  return join(dir, "linear-app");
}

const resolve = async (reference: string) =>
  reference === SETTINGS.clientId
    ? ok(CLIENT_ID)
    : reference === SETTINGS.clientSecret
      ? ok(SECRET)
      : failed("credential-command", `no value for ${reference}`);

/** A token endpoint that hands out `token-1`, `token-2`, … and remembers each request's form. */
function tokenEndpoint(
  answer: (n: number) => Response = (n) =>
    Response.json({
      access_token: `token-${n}-abcdefgh`,
      token_type: "Bearer",
      expires_in: THIRTY_DAYS_S,
      scope: "read",
    }),
) {
  const forms: URLSearchParams[] = [];
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    expect(String(url)).toBe(LINEAR_TOKEN_URL);
    forms.push(new URLSearchParams(String(init?.body)));
    return answer(forms.length);
  }) as unknown as typeof fetch;
  return { forms, fetchImpl };
}

describe("a Linear application's token", () => {
  it("is obtained with the client-credentials grant for reading, cached readable by the host user alone, without the client secret", async () => {
    const dir = scratch();
    const records: CallRecord[] = [];
    const { forms, fetchImpl } = tokenEndpoint();
    const now = Date.parse("2026-12-09T12:00:00Z");
    const source = appTokenSource({
      settings: SETTINGS,
      dir,
      resolve,
      fetchImpl,
      clock: () => now,
      record: (event) => records.push(event),
    });
    const got = await source.token();
    expect(got.ok && got.value.token).toBe("token-1-abcdefgh");
    expect(got.ok && got.value.credential).toBe(appCredential(CLIENT_ID));
    expect(got.ok && got.value.expiresAt).toBe(now + THIRTY_DAYS_S * 1000);
    expect(Object.fromEntries(forms[0] ?? [])).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      scope: "read",
    });

    const file = appCacheFile(dir, SETTINGS);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const cached = readFileSync(file, "utf8");
    expect(cached).toContain("token-1-abcdefgh");
    expect(cached).not.toContain(SECRET);
    expect(cached).not.toContain(CLIENT_ID);
    // Written whole: no temporary file is left beside it.
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      system: "linear",
      credential: appCredential(CLIENT_ID),
      operation: TOKEN_OPERATION,
      requests: 1,
      failure: null,
    });
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });

  it("is shared through the cache and renewed a margin before it expires, with no person's step", async () => {
    const dir = scratch();
    const { forms, fetchImpl } = tokenEndpoint();
    let now = Date.parse("2026-12-09T12:00:00Z");
    const open = () =>
      appTokenSource({
        settings: SETTINGS,
        dir,
        resolve,
        fetchImpl,
        clock: () => now,
        record: () => undefined,
      });
    const first = await open().token();
    expect(first.ok && first.value.token).toBe("token-1-abcdefgh");
    // Another process reads the cached token rather than obtaining its own.
    const other = open();
    now += 28 * DAY;
    expect((await other.token()).ok).toBe(true);
    expect(forms).toHaveLength(1);
    // A day before expiry the token is replaced, while it still works.
    now = first.ok ? first.value.expiresAt - DAY + 1 : now;
    const renewed = await other.token();
    expect(renewed.ok && renewed.value.token).toBe("token-2-abcdefgh");
    expect(forms).toHaveLength(2);
    expect(renewalMarginMs(30 * DAY)).toBe(DAY);
    expect(renewalMarginMs(10 * 3_600_000)).toBe(3_600_000);
  });

  it("is obtained again once Linear refused it, and the refused one is never handed out again", async () => {
    const dir = scratch();
    const { forms, fetchImpl } = tokenEndpoint();
    const source = appTokenSource({
      settings: SETTINGS,
      dir,
      resolve,
      fetchImpl,
      record: () => undefined,
    });
    const first = await source.token();
    expect(first.ok).toBe(true);
    const again = await source.token(first.ok ? first.value.token : "");
    expect(again.ok && again.value.token).toBe("token-2-abcdefgh");
    expect(forms).toHaveLength(2);
  });

  it("fails the renewal without requesting again if OAuth reissues the refused token", async () => {
    const refused = "token-refused";
    const { forms, fetchImpl } = tokenEndpoint((request) =>
      request > 2
        ? new Response("unexpected further renewal", { status: 503 })
        : Response.json({
            access_token: refused,
            expires_in: THIRTY_DAYS_S,
          }),
    );
    const source = appTokenSource({
      settings: SETTINGS,
      dir: scratch(),
      resolve,
      fetchImpl,
      record: () => undefined,
    });
    expect(await source.token()).toMatchObject({
      ok: true,
      value: { token: refused },
    });
    const renewed = await source.token(refused);
    expect(forms).toHaveLength(2);
    expect(renewed).toMatchObject({
      ok: false,
      failure: { code: "unauthorized" },
    });
  });

  it("renews for a waiter if a shared request obtains the token that waiter refused", async () => {
    const release = Promise.withResolvers<void>();
    const { forms, fetchImpl } = tokenEndpoint();
    const source = appTokenSource({
      settings: SETTINGS,
      dir: scratch(),
      resolve: async (reference) => {
        await release.promise;
        return resolve(reference);
      },
      fetchImpl,
      record: () => undefined,
    });
    const first = source.token();
    const other = source.token("token-1-abcdefgh");
    release.resolve();
    const [initial, renewed] = await Promise.all([first, other]);
    expect(initial.ok && initial.value.token).toBe("token-1-abcdefgh");
    expect(renewed.ok && renewed.value.token).toBe("token-2-abcdefgh");
    expect(forms).toHaveLength(2);
  });

  it("is obtained once when processes ask at the same time: each reads the cache again under the lock", async () => {
    const dir = scratch();
    const { forms, fetchImpl } = tokenEndpoint();
    const sources = [1, 2, 3].map(() =>
      appTokenSource({
        settings: SETTINGS,
        dir,
        resolve,
        fetchImpl,
        record: () => undefined,
      }),
    );
    const got = await Promise.all(sources.map((s) => s.token()));
    expect(got.map((g) => g.ok && g.value.token)).toEqual([
      "token-1-abcdefgh",
      "token-1-abcdefgh",
      "token-1-abcdefgh",
    ]);
    expect(forms).toHaveLength(1);
  });

  it.each(["first", "second"] as const)(
    "cancelling the %s waiter leaves one token request for the other",
    async (which) => {
      const entered = Promise.withResolvers<AbortSignal | null | undefined>();
      const reply = Promise.withResolvers<Response>();
      let requests = 0;
      const source = appTokenSource({
        settings: SETTINGS,
        dir: scratch(),
        resolve,
        fetchImpl: (async (_url, init) => {
          requests++;
          entered.resolve(init?.signal);
          return reply.promise;
        }) as typeof fetch,
        record: () => undefined,
      });
      const caller = new AbortController();
      const first = source.token(
        undefined,
        which === "first" ? caller.signal : undefined,
      );
      const sentSignal = await entered.promise;
      const second = source.token(
        undefined,
        which === "second" ? caller.signal : undefined,
      );
      const [stopped, active] =
        which === "first" ? [first, second] : [second, first];
      caller.abort(new Error("reader stopped"));
      try {
        expect(sentSignal?.aborted).toBe(false);
        const result = await stopped;
        expect(result.ok ? "" : result.failure.reason).toContain("cancelled");
      } finally {
        reply.resolve(
          Response.json({
            access_token: "shared-token",
            expires_in: THIRTY_DAYS_S,
          }),
        );
        await Promise.all([stopped, active]);
      }
      const result = await active;
      expect(result.ok && result.value.token).toBe("shared-token");
      expect(requests).toBe(1);
    },
  );

  it("stops resolving the client between its two credentials when every waiter cancels", async () => {
    const dir = scratch();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const references: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const source = appTokenSource({
      settings: SETTINGS,
      dir,
      resolve: async (reference, signal) => {
        references.push(reference);
        signals.push(signal);
        if (reference === SETTINGS.clientId) {
          entered.resolve();
          await release.promise;
          return ok(CLIENT_ID);
        }
        return ok(SECRET);
      },
      fetchImpl: (async () => {
        throw new Error("no token request follows every caller giving up");
      }) as unknown as typeof fetch,
      record: () => undefined,
    });
    const caller = new AbortController();
    const waiting = source.token(undefined, caller.signal);
    await entered.promise;
    caller.abort(new Error("reader stopped"));
    release.resolve();
    const result = await waiting;
    expect(result.ok ? "" : result.failure.reason).toContain("cancelled");
    // The renewal lets go of the cache lock only after it has stopped.
    const lockFile = fileLockPath(
      appCacheFile(dir, SETTINGS),
      dir,
      "linear-app",
    );
    const deadline = performance.now() + 5_000;
    while (existsSync(lockFile) && performance.now() < deadline)
      await Bun.sleep(10);
    expect(existsSync(lockFile)).toBe(false);
    expect(references).toEqual([SETTINGS.clientId]);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("fails as a closed failure class when the request fails, recorded under the application", async () => {
    const cases: Array<[() => Response | Promise<Response>, string]> = [
      [
        () => Response.json({ error: "invalid_client" }, { status: 400 }),
        "unauthorized",
      ],
      [() => new Response("down", { status: 503 }), "server-fault"],
      [() => Response.json({ token_type: "Bearer" }), "invalid"],
      [
        () => Response.json({ error: "slow down" }, { status: 429 }),
        "rate-limited",
      ],
      [
        () => {
          throw new Error("ECONNRESET");
        },
        "unreachable",
      ],
    ];
    for (const [answer, code] of cases) {
      const records: CallRecord[] = [];
      const fetchImpl = (async () => answer()) as unknown as typeof fetch;
      const got = await appTokenSource({
        settings: SETTINGS,
        dir: scratch(),
        resolve,
        fetchImpl,
        record: (event) => records.push(event),
      }).token();
      expect([code, got.ok ? null : got.failure.code]).toEqual([code, code]);
      if (code === "unreachable")
        expect(got.ok ? null : got.failure.cause).toBeInstanceOf(Error);
      expect(got.ok ? "" : got.failure.reason).not.toContain(SECRET);
      expect(
        records.map((r) => [r.operation, r.credential, r.failure]),
      ).toEqual([[TOKEN_OPERATION, appCredential(CLIENT_ID), code]]);
    }
  });

  it("sends nothing when the host cannot resolve the client's references", async () => {
    const records: CallRecord[] = [];
    const { forms, fetchImpl } = tokenEndpoint();
    const got = await appTokenSource({
      settings: SETTINGS,
      dir: scratch(),
      resolve: async () => failed("credential-command", "the vault is locked"),
      fetchImpl,
      record: (event) => records.push(event),
    }).token();
    expect(got.ok ? null : got.failure.code).toBe("unauthorized");
    expect(got.ok ? "" : got.failure.reason).toContain("the vault is locked");
    expect(forms).toHaveLength(0);
    expect(records).toHaveLength(0);
  });

  it("keeps each team's visibility, and says what a record changed", async () => {
    const dir = scratch();
    const { fetchImpl } = tokenEndpoint();
    const open = () =>
      appTokenSource({
        settings: SETTINGS,
        dir,
        resolve,
        fetchImpl,
        record: () => undefined,
      });
    expect(open().team("ENG")).toBeNull();
    expect(await open().recordTeam("ENG", false)).toEqual({
      change: "new",
      written: true,
    });
    expect(await open().recordTeam("ENG", false)).toEqual({
      change: "same",
      written: true,
    });
    expect(open().team("ENG")?.visible).toBe(false);
    expect(await open().recordTeam("ENG", true)).toEqual({
      change: "changed",
      written: true,
    });
    expect(statSync(appCacheFile(dir, SETTINGS)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(
    skipsOnWindows("file-system", "directory modes are POSIX") ||
      process.getuid?.() === 0,
  )(
    "fails as a token failure, never a throw, when its cache cannot be written, and is not asked again for a while",
    async () => {
      const dir = scratch();
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o500);
      try {
        const { forms, fetchImpl } = tokenEndpoint();
        const source = appTokenSource({
          settings: SETTINGS,
          dir,
          resolve,
          fetchImpl,
          record: () => undefined,
        });
        const got = await source.token();
        expect(got.ok ? null : got.failure.code).toBe("local-contention");
        expect(got.ok ? "" : got.failure.reason).toContain(
          "could not be locked or written",
        );
        expect((await source.token()).ok).toBe(false);
        expect(forms).toHaveLength(0);
        expect(await source.recordTeam("ENG", true)).toEqual({
          change: "new",
          written: false,
        });
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it("does not enter a lock freed after its waiter cancels", async () => {
    const dir = scratch();
    const key = join(dir, "cache");
    const lock = { root: dir, name: "test" };
    const release = Promise.withResolvers<void>();
    const holder = withFileLock(key, () => release.promise, lock);
    const caller = new AbortController();
    const waiting = withFileLock(key, async () => "entered", {
      ...lock,
      signal: caller.signal,
    });
    caller.abort();
    release.resolve();
    await holder;
    expect(await waiting).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("stops waiting for another process's lock when the caller cancels, without holding the application off", async () => {
    const dir = scratch();
    const { forms, fetchImpl } = tokenEndpoint();
    const source = appTokenSource({
      settings: SETTINGS,
      dir,
      resolve,
      fetchImpl,
      record: () => undefined,
    });
    const release = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const holder = withFileLock(
      appCacheFile(dir, SETTINGS),
      async () => {
        taken.resolve();
        await release.promise;
      },
      { root: dir, name: "linear-app" },
    );
    await taken.promise;
    const began = performance.now();
    const waited = await source.token(undefined, AbortSignal.timeout(100));
    expect(waited.ok ? null : waited.failure.reason).toContain("cancelled");
    expect(performance.now() - began).toBeLessThan(5_000);
    release.resolve();
    await holder;
    // The cancellation held nothing off: the next call obtains a token.
    const next = await source.token();
    expect(next.ok && next.value.token).toBe("token-1-abcdefgh");
    expect(forms).toHaveLength(1);
  });

  it("is not requested again while the run holds the OAuth endpoint, which did not answer", async () => {
    const holds = join(scratch(), "..", "holds.json");
    holdUnanswered(holds);
    try {
      const { forms, fetchImpl } = tokenEndpoint(
        () => new Response("down", { status: 503 }),
      );
      const open = () =>
        appTokenSource({
          settings: SETTINGS,
          dir: scratch(),
          resolve,
          fetchImpl,
          record: () => undefined,
        });
      expect((await open().token()).ok).toBe(false);
      expect(
        await guarded(
          "linear",
          async () => "sent",
          () => null,
          () => "held",
        ),
      ).toBe("sent");
      const got = await open().token();
      expect(got.ok ? null : got.failure.code).toBe("server-fault");
      expect(got.ok ? "" : got.failure.reason).toContain(
        "not asked again before the next",
      );
      expect(forms).toHaveLength(1);
    } finally {
      stopHolding();
    }
  });
});
