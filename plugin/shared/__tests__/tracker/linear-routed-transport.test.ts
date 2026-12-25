import { afterEach, describe, expect, it } from "bun:test";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetGovernor,
  credentialKey,
  memoryBudgetStore,
} from "../../outbound/budget.ts";
import { failureOf } from "../../outbound/failure.ts";
import { holdUnanswered, stopHolding } from "../../outbound/hold.ts";
import { type CallRecord, withLedgerWriter } from "../../outbound/ledger.ts";
import { ok } from "../../outcome.ts";
import {
  type AppToken,
  appCredential,
  appTokenSource,
  FAILURE_HOLD_MS,
  LINEAR_TOKEN_URL,
  TOKEN_OPERATION,
} from "../../../../packages/harness/src/shared/tracker/linear-app-token.ts";
import {
  documentOperation,
  TEAM_VISIBLE_OPERATION,
} from "../../../../packages/harness/src/shared/tracker/linear-credential-routes.ts";
import {
  applicationTransport,
  configuredTransport,
  routedTransport,
} from "../../../../packages/harness/src/shared/tracker/linear-routed-transport.ts";
import type { LinearAppSettings } from "../../tracker/linear-settings.ts";
import { trackerConfigFromBranch } from "../../tracker/config.ts";
import {
  defaultTransport,
  dispatchCredential,
  httpTransport,
  type LinearTransport,
} from "../../../../packages/harness/src/shared/tracker/linear-transport.ts";

const PERSONAL = "lin_api_personal_0123456789";
const CLIENT_ID = "client-id-0123456789";
const SECRET = "client-secret-abcdefghijklmnop";
const SETTINGS: LinearAppSettings = {
  clientId: "op://vault/linear-app/client-id",
  clientSecret: "op://vault/linear-app/client-secret",
};
const THIRTY_DAYS_S = 30 * 24 * 3600;
const DAY = 86_400_000;
const APP_KEY = appCredential(CLIENT_ID);
const PERSONAL_KEY = credentialKey("linear", PERSONAL);

const QUEUE =
  "query TrackerQueue($filter: IssueFilter!) { issues { nodes { id } } }";
const VIEWER = "query TrackerViewer { viewer { id name } }";
const UPDATE =
  "mutation TrackerUpdate($id: String!) { issueUpdate(id: $id) { success } }";
const ISSUE = "query TrackerIssue($id: String!) { issue(id: $id) { id } }";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "linear-routed-"));
  dirs.push(dir);
  return dir;
}

interface Behaviour {
  /** The configured team is private: the application sees no team. */
  privateTeam?: boolean;
  /** The visibility answer carries no team list at all. */
  noTeamList?: boolean;
  /** Application tokens Linear refuses. */
  refused?: (token: string) => boolean;
  /** The application's allowance is spent. */
  appLimited?: boolean;
  /** The application cannot see the entity a read names. */
  appNotFound?: boolean;
  /** The token endpoint refuses the client. */
  tokenRefused?: boolean;
  /** The application may not read the entity a read names (GraphQL `FORBIDDEN`). */
  appForbidden?: boolean;
}

const graphQLError = (message: string, code: string | null, status = 200) =>
  Response.json(
    {
      errors: [code === null ? { message } : { message, extensions: { code } }],
    },
    { status },
  );

/** What Linear answers a request on an application token; `null` for the ordinary answer. */
function appAnswer(
  behaviour: Behaviour,
  token: string,
  operation: string | null,
): Response | null {
  if (behaviour.refused?.(token) === true)
    return graphQLError("Authentication required", "AUTHENTICATION_ERROR", 401);
  if (behaviour.appLimited === true)
    return graphQLError("Rate limited", "RATELIMITED", 429);
  if (operation === TEAM_VISIBLE_OPERATION && behaviour.noTeamList === true)
    return Response.json({ data: { teams: null } });
  if (operation === TEAM_VISIBLE_OPERATION)
    return Response.json({
      data: {
        teams: { nodes: behaviour.privateTeam === true ? [] : [{ id: "t1" }] },
      },
    });
  if (behaviour.appNotFound === true)
    return graphQLError("Entity not found: Issue", null);
  if (behaviour.appForbidden === true && operation === "TrackerIssue")
    return graphQLError("Forbidden", "FORBIDDEN");
  return null;
}

/** Linear's token endpoint: a new token each time, or the client refused. */
function tokenAnswer(behaviour: Behaviour, minted: { n: number }): Response {
  if (behaviour.tokenRefused === true)
    return Response.json({ error: "invalid_client" }, { status: 401 });
  minted.n += 1;
  return Response.json({
    access_token: `app-token-${minted.n}-abcdefgh`,
    token_type: "Bearer",
    expires_in: THIRTY_DAYS_S,
    scope: "read",
  });
}

/** Linear's API and token endpoint, recording which credential each request carried. */
function fakeLinear(behaviour: Behaviour = {}) {
  const sent: Array<{ auth: string; operation: string | null }> = [];
  const minted = { n: 0 };
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (String(url) === LINEAR_TOKEN_URL) return tokenAnswer(behaviour, minted);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? "";
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    const operation = documentOperation(query);
    sent.push({ auth, operation });
    const special = auth.startsWith("Bearer ")
      ? appAnswer(behaviour, auth.slice("Bearer ".length), operation)
      : null;
    return special ?? Response.json({ data: { ok: operation } });
  }) as unknown as typeof fetch;
  return { sent, minted, fetchImpl };
}

const resolve = async (reference: string) =>
  ok(reference === SETTINGS.clientId ? CLIENT_ID : SECRET);

/** A routed transport over `linear`, its calls recorded and its notes kept. */
function routed(
  linear: ReturnType<typeof fakeLinear>,
  options: {
    dir?: string;
    clock?: () => number;
    team?: string | null;
    application?: (token: AppToken) => LinearTransport;
  } = {},
) {
  const records: CallRecord[] = [];
  const notes: string[] = [];
  const record = (event: CallRecord) => records.push(event);
  const transport = routedTransport({
    personal: httpTransport(PERSONAL, linear.fetchImpl, undefined, { record }),
    source: appTokenSource({
      settings: SETTINGS,
      dir: options.dir ?? join(scratch(), "linear-app"),
      resolve,
      fetchImpl: linear.fetchImpl,
      record,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    }),
    team: options.team === undefined ? "ENG" : options.team,
    application:
      options.application ??
      applicationTransport(linear.fetchImpl, undefined, record),
    note: (line) => notes.push(line),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return { transport, records, notes };
}

const byCredential = (records: CallRecord[]) =>
  records.map((r) => [
    r.operation,
    r.credential === APP_KEY
      ? "application"
      : r.credential === PERSONAL_KEY
        ? "personal"
        : r.credential,
  ]);

describe("Linear calls with an application beside the personal key", () => {
  it("sends bookkeeping reads on the application token and writes on the personal key, each recorded under its credential", async () => {
    const linear = fakeLinear();
    const { transport, records, notes } = routed(linear);
    expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
    await transport(VIEWER, {});
    await transport(UPDATE, { id: "x" });
    await transport(QUEUE, {});
    expect(linear.sent).toEqual([
      {
        auth: "Bearer app-token-1-abcdefgh",
        operation: TEAM_VISIBLE_OPERATION,
      },
      { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerQueue" },
      { auth: PERSONAL, operation: "TrackerViewer" },
      { auth: PERSONAL, operation: "TrackerUpdate" },
      { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerQueue" },
    ]);
    expect(byCredential(records)).toEqual([
      [TOKEN_OPERATION, "application"],
      [TEAM_VISIBLE_OPERATION, "application"],
      ["TrackerQueue", "application"],
      ["TrackerViewer", "personal"],
      ["TrackerUpdate", "personal"],
      ["TrackerQueue", "application"],
    ]);
    expect(linear.minted.n).toBe(1);
    // The first visibility record is said once; no secret is said or kept.
    expect(notes).toEqual([
      "Linear: team ENG is visible to the application; its reads go on the application token",
    ]);
    expect(JSON.stringify([records, notes])).not.toContain(SECRET);
  });

  it.each(["first", "second"] as const)(
    "cancelling the %s read leaves one team probe for the other",
    async (which) => {
      const linear = fakeLinear();
      const entered = Promise.withResolvers<AbortSignal | undefined>();
      const reply = Promise.withResolvers<void>();
      let probes = 0;
      const { transport } = routed(linear, {
        application: () => async (query, _, signal) => {
          if (documentOperation(query) !== TEAM_VISIBLE_OPERATION)
            return "application";
          probes++;
          entered.resolve(signal);
          await reply.promise;
          signal?.throwIfAborted();
          return { teams: { nodes: [{ id: "team" }] } };
        },
      });
      const caller = new AbortController();
      const first = transport(
        QUEUE,
        {},
        which === "first" ? caller.signal : undefined,
      );
      const sentSignal = await entered.promise;
      const second = transport(
        QUEUE,
        {},
        which === "second" ? caller.signal : undefined,
      );
      const [stopped, active] =
        which === "first" ? [first, second] : [second, first];
      caller.abort(new Error("reader stopped"));
      try {
        expect(sentSignal?.aborted).toBe(false);
        await expect(stopped).rejects.toThrow("reader stopped");
      } finally {
        reply.resolve();
        await Promise.allSettled([stopped, active]);
      }
      expect(await active).toBe("application");
      expect(probes).toBe(1);
      expect(linear.sent).toEqual([]);
    },
  );

  it("can read with the personal key after the only team probe caller cancels", async () => {
    const linear = fakeLinear();
    const entered = Promise.withResolvers<void>();
    const fetchImpl = (async (url, init) => {
      if (
        String(url) !== LINEAR_TOKEN_URL &&
        String(init?.body).includes(TEAM_VISIBLE_OPERATION)
      ) {
        const signal = init?.signal;
        if (!signal) throw new Error("the probe must have a signal");
        entered.resolve();
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      return linear.fetchImpl(url, init);
    }) as typeof fetch;
    const holds = join(scratch(), "holds.json");
    // Make the visibility query the probe of the earlier GraphQL outage.
    writeFileSync(
      holds,
      JSON.stringify({
        linear: { at: "2026-12-09T12:00:00.000Z", reason: "Earlier outage" },
      }),
    );
    holdUnanswered(holds);
    try {
      const { transport } = routed({ ...linear, fetchImpl });
      const caller = new AbortController();
      const probing = transport(QUEUE, {}, caller.signal);
      await entered.promise;
      caller.abort(new Error("reader stopped"));
      await expect(probing).rejects.toThrow("reader stopped");
      expect(await transport(VIEWER, {})).toEqual({ ok: "TrackerViewer" });
      expect(linear.sent).toEqual([
        { auth: PERSONAL, operation: "TrackerViewer" },
      ]);
    } finally {
      stopHolding();
    }
  });

  it("obtains a refused token again once and resends the read, with no person's step", async () => {
    const linear = fakeLinear({
      refused: (token) => token.startsWith("app-token-1-"),
    });
    const { transport, records, notes } = routed(linear);
    // The visibility probe meets the refusal first, and is resent on a new token.
    expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
    expect(linear.minted.n).toBe(2);
    expect(linear.sent.map((s) => s.auth)).toEqual([
      "Bearer app-token-1-abcdefgh",
      "Bearer app-token-2-abcdefgh",
      "Bearer app-token-2-abcdefgh",
    ]);
    expect(records.filter((r) => r.operation === TOKEN_OPERATION)).toHaveLength(
      2,
    );
    expect(notes.filter((n) => n.includes("cannot be used"))).toEqual([]);
  });

  it("renews the cached token before it expires, without a refusal", async () => {
    const linear = fakeLinear();
    let now = Date.parse("2026-12-09T12:00:00Z");
    const dir = join(scratch(), "linear-app");
    await routed(linear, { dir, clock: () => now }).transport(QUEUE, {});
    now += 29 * DAY + 1;
    const later = routed(linear, { dir, clock: () => now });
    await later.transport(QUEUE, {});
    expect(linear.minted.n).toBe(2);
    expect(linear.sent.at(-1)?.auth).toBe("Bearer app-token-2-abcdefgh");
  });

  it("reads through the personal key when Linear refuses a newly obtained token too, and says so once", async () => {
    const linear = fakeLinear({ refused: () => true });
    const { transport, notes } = routed(linear);
    expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
    await transport(QUEUE, {});
    // Refused twice, the application is not asked again for a while.
    expect(linear.minted.n).toBe(2);
    expect(linear.sent.at(-1)).toEqual({
      auth: PERSONAL,
      operation: "TrackerQueue",
    });
    expect(notes).toEqual([
      'Linear: the application token cannot be used (Linear refused a newly obtained token too: Linear API errors: [{"message":"Authentication required","extensions":{"code":"AUTHENTICATION_ERROR"}}]); its reads go on the personal key for now',
    ]);
  });

  it("reads through the personal key when no token can be obtained, asking once for a while and saying why once, never the secret", async () => {
    const linear = fakeLinear({ tokenRefused: true });
    const { transport, notes, records } = routed(linear);
    await transport(QUEUE, {});
    await transport(ISSUE, { id: "ENG-1" });
    expect(linear.sent).toEqual([
      { auth: PERSONAL, operation: "TrackerQueue" },
      { auth: PERSONAL, operation: "TrackerIssue" },
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("HTTP 401 (invalid_client)");
    expect(notes[0]).not.toContain(SECRET);
    expect(
      records
        .filter((r) => r.operation === TOKEN_OPERATION)
        .map((r) => r.failure),
    ).toEqual(["unauthorized"]);
  });

  it("reads a team the application cannot see through the personal key, recording the fallback once rather than every tick", async () => {
    const linear = fakeLinear({ privateTeam: true });
    let now = Date.parse("2026-12-09T12:00:00Z");
    const dir = join(scratch(), "linear-app");
    const tick = routed(linear, { dir, clock: () => now });
    await tick.transport(QUEUE, {});
    await tick.transport(ISSUE, { id: "ENG-1" });
    expect(linear.sent).toEqual([
      {
        auth: "Bearer app-token-1-abcdefgh",
        operation: TEAM_VISIBLE_OPERATION,
      },
      { auth: PERSONAL, operation: "TrackerQueue" },
      { auth: PERSONAL, operation: "TrackerIssue" },
    ]);
    expect(tick.notes).toEqual([
      "Linear: team ENG is not visible to the application (an application sees public teams only); its reads go on the personal key",
    ]);
    // The next tick reads the record and asks nothing; a day later it checks again, and an unchanged answer is not said again.
    const next = routed(linear, { dir, clock: () => now });
    await next.transport(QUEUE, {});
    expect(next.notes).toEqual([]);
    expect(
      linear.sent.filter((s) => s.operation === TEAM_VISIBLE_OPERATION),
    ).toHaveLength(1);
    now += DAY;
    const dayLater = routed(linear, { dir, clock: () => now });
    await dayLater.transport(QUEUE, {});
    expect(
      linear.sent.filter((s) => s.operation === TEAM_VISIBLE_OPERATION),
    ).toHaveLength(2);
    expect(dayLater.notes).toEqual([]);
  });

  it("treats a visibility answer with no team list as unlearned, not as a private team", async () => {
    const linear = fakeLinear({ noTeamList: true });
    const dir = join(scratch(), "linear-app");
    let now = Date.parse("2026-01-01T00:00:00Z");
    const tick = routed(linear, { dir, clock: () => now });
    await tick.transport(QUEUE, {});
    expect(tick.notes).toEqual([
      "Linear: the team visibility answer for ENG held no team list; its reads go on the personal key for now",
    ]);
    // Held for a while: further reads do not re-send the probe.
    await tick.transport(QUEUE, {});
    const probes = () =>
      linear.sent.filter((s) => s.operation === TEAM_VISIBLE_OPERATION);
    expect(probes()).toHaveLength(1);
    now += FAILURE_HOLD_MS + 1;
    await tick.transport(QUEUE, {});
    expect(probes()).toHaveLength(2);
  });

  it("keeps a spent application allowance its own: the read fails rather than move onto the person's", async () => {
    const linear = fakeLinear({ appLimited: true });
    const { transport } = routed(linear);
    const error = await transport(QUEUE, {}).catch((e: unknown) => e);
    expect(failureOf(error).code).toBe("rate-limited");
    expect(linear.sent.every((s) => s.auth.startsWith("Bearer "))).toBe(true);
  });

  it("reads an entity the application cannot see through the personal key", async () => {
    const linear = fakeLinear({ appNotFound: true });
    const { transport } = routed(linear);
    expect(await transport(ISSUE, { id: "OPS-1" })).toEqual({
      ok: "TrackerIssue",
    });
    expect(linear.sent.slice(-2)).toEqual([
      { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerIssue" },
      { auth: PERSONAL, operation: "TrackerIssue" },
    ]);
  });

  it("reads an entity the application is forbidden through the personal key, without a new token or holding the application off", async () => {
    const linear = fakeLinear({ appForbidden: true });
    const { transport, notes } = routed(linear);
    expect(await transport(ISSUE, { id: "OPS-1" })).toEqual({
      ok: "TrackerIssue",
    });
    await transport(QUEUE, {});
    expect(linear.minted.n).toBe(1);
    expect(linear.sent.slice(1)).toEqual([
      { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerIssue" },
      { auth: PERSONAL, operation: "TrackerIssue" },
      { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerQueue" },
    ]);
    expect(notes.filter((n) => n.includes("cannot be used"))).toEqual([]);
  });

  it("says a forbidden application read once, never on every read", async () => {
    const linear = fakeLinear({ appForbidden: true });
    const { transport, notes } = routed(linear);
    await transport(ISSUE, { id: "OPS-1" });
    await transport(ISSUE, { id: "OPS-2" });
    expect(notes.filter((n) => n.includes("FORBIDDEN"))).toHaveLength(1);
  });

  it("reads through the personal key when the application's path fails with something other than Linear's answer", async () => {
    const linear = fakeLinear();
    const { transport, notes } = routed(linear, {
      application: () => async () => {
        throw new TypeError("a local fault");
      },
    });
    expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
    expect(linear.sent).toEqual([
      { auth: PERSONAL, operation: "TrackerQueue" },
    ]);
    expect(notes).toEqual([
      "Linear: the application token cannot be used (a local fault); its reads go on the personal key for now",
    ]);
  });

  const unprivileged =
    !skipsOnWindows("file-system", "directory modes are POSIX") &&
    process.getuid?.() !== 0;

  it.skipIf(!unprivileged)(
    "reads through the personal key when the token cache cannot be written",
    async () => {
      const linear = fakeLinear();
      const dir = join(scratch(), "linear-app");
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o500);
      try {
        const { transport, notes } = routed(linear, { dir });
        expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
        await transport(ISSUE, { id: "ENG-1" });
        expect(linear.sent).toEqual([
          { auth: PERSONAL, operation: "TrackerQueue" },
          { auth: PERSONAL, operation: "TrackerIssue" },
        ]);
        expect(linear.minted.n).toBe(0);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("could not be locked or written");
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it.skipIf(!unprivileged)(
    "keeps reading on the application when a team record cannot be written, and says it was not recorded",
    async () => {
      const linear = fakeLinear();
      let now = Date.parse("2026-12-09T12:00:00Z");
      const dir = join(scratch(), "linear-app");
      await routed(linear, { dir, clock: () => now }).transport(QUEUE, {});
      now += DAY;
      chmodSync(dir, 0o500);
      try {
        const { transport, notes } = routed(linear, { dir, clock: () => now });
        expect(await transport(QUEUE, {})).toEqual({ ok: "TrackerQueue" });
        expect(linear.sent.slice(-2)).toEqual([
          {
            auth: "Bearer app-token-1-abcdefgh",
            operation: TEAM_VISIBLE_OPERATION,
          },
          { auth: "Bearer app-token-1-abcdefgh", operation: "TrackerQueue" },
        ]);
        expect(notes).toEqual([
          "Linear: team ENG is visible to the application; its reads go on the application token (the record could not be written to the application's cache, so the next process checks again)",
        ]);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it("keeps every call on the personal key when built without a team", async () => {
    const linear = fakeLinear();
    const { transport } = routed(linear, { team: null });
    await transport(QUEUE, {});
    expect(linear.sent).toEqual([
      { auth: PERSONAL, operation: "TrackerQueue" },
    ]);
    expect(linear.minted.n).toBe(0);
  });
});

describe("the transport a repository's configuration builds", () => {
  const governor = () =>
    budgetGovernor(memoryBudgetStore(), { share: () => null });

  it("sends every call as today on a host with only the personal key", async () => {
    const env = { LINEAR_API_KEY: PERSONAL, JIG_HOME: scratch() };
    const sends = async (
      build: (f: typeof fetch) => ReturnType<typeof defaultTransport>,
    ) => {
      const linear = fakeLinear();
      const records: CallRecord[] = [];
      const transport = build(linear.fetchImpl);
      await withLedgerWriter(
        (event) => records.push(event),
        async () => {
          await transport(QUEUE, {});
          await transport(UPDATE, {});
        },
      );
      return {
        sent: linear.sent,
        minted: linear.minted.n,
        records: records.map((r) => [r.operation, r.credential]),
        dispatch: dispatchCredential(transport),
      };
    };
    const today = await sends((f) => defaultTransport(env, governor(), f));
    const configured = await sends((f) =>
      configuredTransport({
        team: "ENG",
        app: null,
        env,
        governor: governor(),
        fetchImpl: f,
      }),
    );
    expect(configured).toEqual(today);
    expect(configured.sent.map((s) => s.auth)).toEqual([PERSONAL, PERSONAL]);
    expect(configured.records).toEqual([
      ["TrackerQueue", PERSONAL_KEY],
      ["TrackerUpdate", PERSONAL_KEY],
    ]);
    expect(configured.minted).toBe(0);
  });

  it("routes the tracker settings a branch builds with the user layer's application", async () => {
    const root = scratch();
    const home = scratch();
    const script = `const r = process.argv.at(-1); process.stdout.write(r.endsWith("client-id") ? ${JSON.stringify(CLIENT_ID)} : ${JSON.stringify(SECRET)})`;
    writeFileSync(
      join(home, "dispatch.yaml"),
      `credential_command: ${JSON.stringify([process.execPath, "-e", script])}\n`,
    );
    writeFileSync(
      join(home, "jig.yaml"),
      "issue_tracker:\n  linear:\n    app:\n      client_id: op://vault/linear-app/client-id\n      client_secret: op://vault/linear-app/client-secret\n",
    );
    const env = {
      LINEAR_API_KEY: PERSONAL,
      JIG_HOME: home,
      PATH: process.env.PATH ?? "",
    };
    const config = trackerConfigFromBranch(
      root,
      "issue_tracker:\n  adapter: linear\n  team: ENG\n",
      env,
    );
    expect(config.team).toBe("ENG");
    expect(config.linear?.app).toEqual(SETTINGS);
    const linear = fakeLinear();
    const records: CallRecord[] = [];
    const transport = configuredTransport({
      team: config.team,
      app: config.linear?.app ?? null,
      env,
      governor: governor(),
      fetchImpl: linear.fetchImpl,
    });
    await withLedgerWriter(
      (event) => records.push(event),
      async () => {
        await transport(QUEUE, {});
        await transport(VIEWER, {});
        await transport(UPDATE, {});
      },
    );
    expect(
      linear.sent.map((s) => [
        s.operation,
        s.auth.startsWith("Bearer ") ? "application" : s.auth,
      ]),
    ).toEqual([
      [TEAM_VISIBLE_OPERATION, "application"],
      ["TrackerQueue", "application"],
      ["TrackerViewer", PERSONAL],
      ["TrackerUpdate", PERSONAL],
    ]);
    expect(byCredential(records)).toEqual([
      [TOKEN_OPERATION, "application"],
      [TEAM_VISIBLE_OPERATION, "application"],
      ["TrackerQueue", "application"],
      ["TrackerViewer", "personal"],
      ["TrackerUpdate", "personal"],
    ]);
  });

  it("resolves the application through the machine file's credential command and reads on its token", async () => {
    const home = scratch();
    mkdirSync(home, { recursive: true });
    const script = `const r = process.argv.at(-1); process.stdout.write(r.endsWith("client-id") ? ${JSON.stringify(CLIENT_ID)} : ${JSON.stringify(SECRET)})`;
    writeFileSync(
      join(home, "dispatch.yaml"),
      `credential_command: ${JSON.stringify([process.execPath, "-e", script])}\n`,
    );
    const env = {
      LINEAR_API_KEY: PERSONAL,
      JIG_HOME: home,
      PATH: process.env.PATH ?? "",
    };
    const linear = fakeLinear();
    const records: CallRecord[] = [];
    const transport = configuredTransport({
      team: "ENG",
      app: SETTINGS,
      env,
      governor: governor(),
      fetchImpl: linear.fetchImpl,
    });
    await withLedgerWriter(
      (event) => records.push(event),
      async () => {
        await transport(QUEUE, {});
        await transport(UPDATE, {});
      },
    );
    expect(
      linear.sent.map((s) => [
        s.operation,
        s.auth.startsWith("Bearer ") ? "application" : s.auth,
      ]),
    ).toEqual([
      [TEAM_VISIBLE_OPERATION, "application"],
      ["TrackerQueue", "application"],
      ["TrackerUpdate", PERSONAL],
    ]);
    expect(byCredential(records)).toEqual([
      [TOKEN_OPERATION, "application"],
      [TEAM_VISIBLE_OPERATION, "application"],
      ["TrackerQueue", "application"],
      ["TrackerUpdate", "personal"],
    ]);
    // The dispatcher's snapshots stay keyed by the personal credential, as today.
    expect(dispatchCredential(transport)).toBe(PERSONAL_KEY);
  });

  it.skipIf(
    skipsOnWindows("file-system", "the fixture command is a POSIX script"),
  )(
    "never runs a credential command found in the repository's checkout",
    async () => {
      const root = scratch();
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const command = join(bin, "repo-credential");
      writeFileSync(
        command,
        `#!/bin/sh\ncase "$1" in *client-id) printf %s ${CLIENT_ID} ;; *) printf %s ${SECRET} ;; esac\n`,
        { mode: 0o755 },
      );
      const reads = async (repositoryRoot?: string) => {
        // Each read has its own Jig home, so no token is cached from the other.
        const home = scratch();
        writeFileSync(
          join(home, "dispatch.yaml"),
          `credential_command: ["repo-credential"]\n`,
        );
        const linear = fakeLinear();
        const transport = configuredTransport({
          team: "ENG",
          app: SETTINGS,
          env: {
            LINEAR_API_KEY: PERSONAL,
            JIG_HOME: home,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
          },
          governor: governor(),
          fetchImpl: linear.fetchImpl,
          ...(repositoryRoot === undefined ? {} : { root: repositoryRoot }),
        });
        await withLedgerWriter(
          () => undefined,
          async () => {
            await transport(QUEUE, {});
          },
        );
        return linear.sent.map((s) => s.auth.startsWith("Bearer "));
      };
      // Outside the working directory the command is found; inside the repository's root it is not.
      expect(await reads()).toEqual([true, true]);
      expect(await reads(root)).toEqual([false]);
    },
  );
});
