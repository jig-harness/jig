import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ledgerReport,
  withLedgerPath,
} from "../../plugin/shared/outbound/ledger.ts";
import { daySpend } from "../../plugin/shared/outbound/provider-budget.ts";
import { capDay } from "../../plugin/shared/outbound/provider-money.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import { canonicalJson } from "./canonical.ts";
import { type CaseSnapshot, CEILINGS } from "./contract.ts";
import {
  currentAuthority,
  preparedAuthority,
  type AuthorityRequest,
} from "./grants.ts";
import { runJudge } from "./judge.ts";
import {
  type Attempt,
  type Attempts,
  beginCheck,
  type Charge,
  chargeFor,
  findAttempt,
  openAttempts,
  procedureMicros,
} from "./spend.ts";
import {
  type GrantsDoc,
  INSTANCE,
  type MachineDoc,
  MODEL,
  REPOSITORY,
  type TestHost,
  testHost,
} from "./test-host.ts";
import {
  answer,
  caseSnapshot,
  frozenCheck,
  INSTRUCTIONS,
  judgeText,
  MARKER,
  POLICY,
  type Provider,
  provider,
  resettingProvider,
} from "./test-judge.ts";

let host: TestHost;
let server: Provider;
let store: Attempts;
let binding: string;

/** Open the store and take the binding a run would be prepared with. */
function prepare(request: AuthorityRequest = host.request): void {
  const opened = openAttempts(host.store);
  if (!opened.ok) throw new Error(opened.failure.reason);
  store = opened.value;
  const read = currentAuthority(request, host.sources);
  if (!read.ok) throw new Error(read.failure.reason);
  binding = read.value.binding;
}

beforeEach(() => {
  server = provider();
  host = testHost(server.url);
  prepare();
});
afterEach(async () => {
  host.cleanup();
  await server.stop();
});

/** What a session came to, and what the store says it cost. */
interface Judged {
  outcome: Awaited<ReturnType<typeof runJudge>>;
  charge: Charge;
}

async function judge(
  snapshot: CaseSnapshot = caseSnapshot(),
  signal: AbortSignal = new AbortController().signal,
  authority = (): ReturnType<typeof preparedAuthority> =>
    preparedAuthority(host.request, host.sources, binding),
): Promise<Judged> {
  const outcome = await withLedgerPath(host.ledger, () =>
    runJudge(
      { instructions: INSTRUCTIONS, snapshot, check: frozenCheck(snapshot) },
      {
        authority,
        attempts: store,
        policy: POLICY,
        signal,
      },
    ),
  );
  return { outcome, charge: chargeFor(store, snapshot.manifest) };
}

/** The result's code, and the same from the stored attempt, where one stands. */
const code = ({ outcome }: Judged): string =>
  outcome.ok ? "complete" : outcome.failure.code;

const attempted = (snapshot = caseSnapshot()): Attempt | null =>
  findAttempt(store, snapshot.manifest, "judge");

const shared = () => {
  const read = currentAuthority(host.request, host.sources);
  const identity = read.ok ? read.value.route.identity : "";
  return daySpend(identity, capDay(currentMs(), "UTC"), host.ledger);
};

const lowerLimit = (limits: Record<string, number>) => (doc: GrantsDoc) => {
  const instances = doc.repositories[REPOSITORY]?.instances ?? {};
  Object.assign(instances[INSTANCE] ?? {}, { limits });
};

const copyOver = (from: string, to: string) => `cp '${from}' '${to}'`;

describe("a judge session", () => {
  test("sends one request and settles it at the reported usage", async () => {
    const result = await judge();
    expect(result.outcome.ok ? "complete" : result.outcome.failure).toBe(
      "complete",
    );
    expect(result.charge).toEqual({ state: "settled", micros: 10_000 });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      path: "/v1/messages",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2026-10-21",
        "x-api-key": host.secret,
      },
    });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(attempted()).toMatchObject({
      state: "settled",
      chargedMicros: 10_000,
      reason: null,
      response: { text: canonicalJson(JSON.parse(judgeText())) },
    });
    const rows = ledgerReport({ path: host.ledger }).rows;
    expect(
      rows.map(({ unit, requests, cost }) => [unit, requests, cost]).sort(),
    ).toEqual([
      ["micro-dollars", 1, 10_000],
      ["requests", 1, 1],
    ]);
  });

  test("the request the provider sees has no tools, no marker and no credential in its body", async () => {
    await judge();
    const body = server.requests[0]?.body ?? "";
    expect(Object.keys(JSON.parse(body)).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "service_tier",
      "system",
    ]);
    expect(body).not.toContain(host.secret);
    expect(body).not.toContain(MARKER);
    expect(body).not.toContain(JSON.stringify(MARKER).slice(1, -1));
  });

  test("a compatible endpoint is sent the same body with a bearer token", async () => {
    host.machine((doc: MachineDoc) => {
      doc.provider_profiles = {
        example: {
          protocol: "anthropic-messages",
          credential_env: "ANTHROPIC_AUTH_TOKEN",
          allowed_hosts: ["127.0.0.1"],
        },
      };
      Object.assign(doc.accounts[0] ?? {}, { provider: "example" });
    });
    host.grant((doc) => {
      Object.assign(doc.repositories[REPOSITORY] ?? {}, {
        allowed_providers: ["example"],
      });
    });
    prepare();
    expect(code(await judge())).toBe("complete");
    const { headers } = server.requests[0] ?? { headers: {} };
    expect(headers).toMatchObject({ authorization: `Bearer ${host.secret}` });
    expect(headers).not.toHaveProperty("x-api-key");
  });

  test("is never made twice", async () => {
    await judge();
    const again = await judge();
    expect(code(again)).toBe("already-attempted");
    expect(again.charge).toEqual({ state: "settled", micros: 10_000 });
    expect(server.requests).toHaveLength(1);
  });

  test("the credential is in no reason, row or result", async () => {
    server.respond = () => answer(`the key is ${host.secret}`);
    const result = await judge();
    expect(code(result)).toBe("unsafe-output");
    expect(JSON.stringify(result)).not.toContain(host.secret);
    for (const file of [host.store, `${host.store}-wal`, host.ledger])
      expect(readFileSync(file).includes(host.secret)).toBe(false);
  });
});

/** Nothing arrived, and nothing is held for it anywhere. */
function nothingSent(result: Judged, reason: string): void {
  expect(code(result)).toBe(reason);
  expect(result.charge).toEqual({ state: "none" });
  expect(server.requests).toEqual([]);
  expect(attempted()).toBeNull();
  expect(procedureMicros(store, caseSnapshot().manifest)).toBe(0);
  expect(shared()).toMatchObject({ runningMicros: 0, retainedMicros: 0 });
}

describe("nothing is sent", () => {
  test("once the grant is revoked", async () => {
    host.grant((doc) => {
      doc.repositories = {};
    });
    nothingSent(await judge(), "denied");
  });

  test("once the route is another one", async () => {
    host.grant((doc) => {
      Object.assign(doc.profiles.investigator ?? {}, { effort: "max" });
    });
    nothingSent(await judge(), "route-drift");
  });

  test("when the grant is revoked after the credential was resolved", async () => {
    const revoked = join(host.dir, "revoked.yaml");
    const granted = host.sources.grantsFile;
    host.grant((doc) => {
      doc.repositories = {};
    });
    await Bun.write(revoked, Bun.file(granted));
    host.grant();
    host.onCredential(copyOver(revoked, granted));
    nothingSent(await judge(), "denied");
  });

  test("when the price changes after the credential was resolved", async () => {
    const changed = join(host.dir, "changed.yaml");
    host.machine((doc) => {
      Object.assign(doc.accounts[0] ?? {}, {
        models: [{ id: MODEL, price: { input: "8.00", output: "20.00" } }],
      });
    });
    await Bun.write(changed, Bun.file(host.sources.machineFile));
    host.machine();
    const raise = copyOver(changed, host.sources.machineFile);
    host.onCredential(raise);
    nothingSent(await judge(), "route-drift");
    // Whatever the caller makes of the change, the reservation has to cover the request.
    host.machine();
    const current = () => currentAuthority(host.request, host.sources);
    nothingSent(await judge(undefined, undefined, current), "unaffordable");
  });

  test("without a credential, and the reason holds nothing the command printed", async () => {
    host.onCredential(`printf '%s' '${host.secret}' >&2; exit 1`);
    const result = await judge();
    nothingSent(result, "provider-failure");
    expect(JSON.stringify(result)).not.toContain(host.secret);
  });

  test("of evidence that holds the marker, or the credential itself", async () => {
    for (const held of [MARKER, host.secret]) {
      const snapshot = caseSnapshot("T", {
        changed_paths: JSON.stringify({ at: held }),
        test_ownership: 1,
      });
      nothingSent(await judge(snapshot), "unsafe-evidence");
    }
  });

  test("over the input limit", async () => {
    const snapshot = caseSnapshot("T", {
      changed_paths: "a ".repeat(8_000),
      test_ownership: 1,
    });
    nothingSent(await judge(snapshot), "too-large");
  });

  test("over the procedure's ceiling", async () => {
    host.grant(lowerLimit({ procedure_micros: 80_000 }));
    prepare();
    nothingSent(await judge(), "unaffordable");
  });

  test("while another attempt is live", async () => {
    const { manifest, digest } = caseSnapshot("U");
    expect(beginCheck(store, manifest, digest, CEILINGS).ok).toBe(true);
    nothingSent(await judge(), "unaffordable");
  });

  test("over the account's day", async () => {
    host.machine((doc) => {
      Object.assign(doc.accounts[0] ?? {}, {
        spend_cap: { daily: "0.08", timezone: "UTC" },
      });
    });
    prepare();
    nothingSent(await judge(), "unaffordable");
  });

  test("when the run was stopped first, and no credential is resolved for it", async () => {
    const resolved = join(host.dir, "resolved");
    host.onCredential(`touch '${resolved}'`);
    nothingSent(await judge(undefined, AbortSignal.abort()), "cancelled");
    expect(existsSync(resolved)).toBe(false);
  });

  test("when the run is stopped while the credential is resolved", async () => {
    const [asked, stopped] = [join(host.dir, "asked"), join(host.dir, "stop")];
    host.onCredential(
      `touch '${asked}'; until [ -e '${stopped}' ]; do sleep 0.01; done`,
    );
    const run = new AbortController();
    const judged = judge(undefined, run.signal);
    const until = performance.now() + 10_000;
    while (!existsSync(asked) && performance.now() < until) await Bun.sleep(2);
    run.abort();
    await Bun.write(stopped, "");
    nothingSent(await judged, "cancelled");
  });

  test("when the send cannot be recorded first", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.state = 'sending' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    nothingSent(await judge(), "unaffordable");
  });

  test("when the session's time passed before the request", async () => {
    // Less than it takes to start the credential command.
    host.grant(lowerLimit({ judge_ms: 1 }));
    prepare();
    nothingSent(await judge(), "timeout");
  });
});

/** The request left, so its whole reservation, or its known charge, is held everywhere. */
function held(
  result: Judged,
  reason: string,
  micros: number | null = null,
): void {
  expect(code(result)).toBe(reason);
  expect(attempted()?.reason).toBe(reason as Attempt["reason"]);
  const reserved = attempted()?.reservedMicros ?? 0;
  expect(reserved).toBeGreaterThan(80_000);
  expect(result.charge).toEqual(
    micros === null
      ? { state: "unresolved", reservedMicros: reserved }
      : { state: "settled", micros },
  );
  const counted = micros ?? reserved;
  expect(procedureMicros(store, caseSnapshot().manifest)).toBe(counted);
  const { spentMicros, retainedMicros, runningMicros } = shared();
  expect(runningMicros).toBe(0);
  expect(spentMicros + retainedMicros).toBe(counted);
  const rows = ledgerReport({ path: host.ledger }).rows;
  expect(rows.filter((row) => row.unit === "micro-dollars")).toMatchObject([
    { requests: 1, unknownCost: micros === null ? 1 : 0 },
  ]);
}

describe("a request that left is charged or held", () => {
  /** What is answered, the case's reason, and the charge where the answer reports one. */
  const failing: [string, () => Response, string, number | null][] = [
    [
      "a 500",
      () => new Response("{}", { status: 500 }),
      "provider-failure",
      null,
    ],
    [
      "a redirect",
      () => new Response(null, { status: 307, headers: { location: "/" } }),
      "provider-failure",
      null,
    ],
    [
      "a refused credential",
      () => new Response("{}", { status: 401 }),
      "denied",
      null,
    ],
    [
      "a body that is not JSON",
      () => new Response("<p>"),
      "provider-failure",
      null,
    ],
    [
      "a body of another form",
      () => Response.json([1]),
      "provider-failure",
      null,
    ],
    [
      "an answer over 256 KiB",
      () => answer("x".repeat(256 * 1024)),
      "too-large",
      null,
    ],
    [
      "another model",
      () => answer(judgeText(), { model: `${MODEL}-20260101` }),
      "route-drift",
      null,
    ],
    [
      "no usage",
      () => answer(judgeText(), { usage: undefined }),
      "provider-failure",
      null,
    ],
    [
      "usage of a cache nobody asked for",
      () =>
        answer(judgeText(), {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 9,
          },
        }),
      "provider-failure",
      null,
    ],
    [
      "usage at another tier's price",
      () =>
        answer(judgeText(), {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            service_tier: "priority",
          },
        }),
      "provider-failure",
      null,
    ],
    [
      "an answer cut at the output limit",
      () => answer(judgeText(), { stop_reason: "max_tokens" }),
      "too-large",
      10_000,
    ],
    [
      "a refusal",
      () => answer("", { stop_reason: "refusal" }),
      "provider-failure",
      10_000,
    ],
    [
      "a tool call beside a whole response",
      () =>
        answer("", {
          content: [
            { type: "text", text: judgeText() },
            { type: "tool_use", id: "a", name: "b", input: {} },
          ],
        }),
      "malformed-response",
      10_000,
    ],
    [
      "a response outside the format",
      () => answer("The check is right."),
      "malformed-response",
      10_000,
    ],
    [
      "more tokens than the request allowed",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 1_000, output_tokens: 4_001 },
        }),
      "unaffordable",
      84_020,
    ],
    [
      "more input than the request had bytes",
      () =>
        answer(judgeText(), {
          usage: { input_tokens: 16_001, output_tokens: 300 },
        }),
      "unaffordable",
      70_004,
    ],
    [
      "a 500 that reports its usage",
      () =>
        Response.json(
          {
            model: MODEL,
            usage: { input_tokens: 1_000, output_tokens: 300 },
          },
          { status: 500 },
        ),
      "provider-failure",
      10_000,
    ],
  ];
  test.each(failing)("after %s", async (_, respond, reason, micros) => {
    server.respond = respond;
    held(await judge(), reason, micros);
    expect(server.requests).toHaveLength(1);
  });

  test("when its charge cannot be recorded, and the answer is not used", async () => {
    store.db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON attempt WHEN NEW.state IN ('settled', 'unknown') BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    const result = await judge();
    expect(code(result)).toBe("unaffordable");
    const reserved = attempted()?.reservedMicros ?? 0;
    expect(result.charge).toEqual({
      state: "unresolved",
      reservedMicros: reserved,
    });
    expect(attempted()).toMatchObject({ state: "sending", response: null });
    expect(shared().runningMicros).toBe(reserved);
  });

  test("after a connection reset once the body was delivered", async () => {
    const reset = resettingProvider();
    try {
      host.machine((doc) => {
        Object.assign(doc.accounts[0] ?? {}, { base_url: reset.url });
      });
      prepare();
      const result = await judge();
      expect(reset.read()).toBe(1);
      held(result, "provider-failure");
    } finally {
      reset.stop();
    }
  });

  test("after its deadline", async () => {
    host.grant(lowerLimit({ judge_ms: 2_000 }));
    prepare();
    server.respond = () => new Promise<Response>(() => undefined);
    held(await judge(), "timeout");
    expect(server.requests).toHaveLength(1);
  });

  test("after the run ends while it is in flight", async () => {
    const run = new AbortController();
    server.respond = () => {
      run.abort();
      return new Promise<Response>(() => undefined);
    };
    held(await judge(undefined, run.signal), "cancelled");
  });

  test("a provider that asked to wait is not asked again, and what was not sent may be", async () => {
    server.respond = () =>
      new Response("{}", { status: 429, headers: { "retry-after": "600" } });
    held(await judge(), "provider-failure");
    const other = caseSnapshot("U");
    const result = await judge(other);
    expect(code(result)).toBe("provider-failure");
    expect(result.charge).toEqual({ state: "none" });
    expect(attempted(other)).toBeNull();
    expect(server.requests).toHaveLength(1);
  });
});
