import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Buffer } from "node:buffer";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../../shared/outbound/budget.ts";
import {
  withLedgerPath,
  withLedgerWriter,
} from "../../../shared/outbound/ledger.ts";
import { BUDGET_MIGRATIONS } from "../../../shared/outbound/schema.ts";
import { closeDatabase, openDatabase } from "../../../shared/records/db.ts";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  signedBody,
} from "../../core/host-wire.ts";
import { callHub } from "../client.ts";

function signingKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    encoded: der.toString("base64url"),
    fingerprint: createHash("sha256").update(der).digest("hex"),
  };
}

const key = signingKey();
const otherKey = signingKey();
const target = { url: "https://hub.internal", fingerprint: key.fingerprint };

function fetchAnswer(
  mode:
    | "valid"
    | "unsigned"
    | "other-key"
    | "other-nonce"
    | "wrong-status"
    | "refused",
): typeof fetch {
  const fetchImpl = async (_url: string, input: RequestInit) => {
    const headers = new Headers(input.headers);
    const nonce = headers.get(NONCE_HEADER) ?? "";
    expect(nonce).toMatch(/^[a-zA-Z0-9_-]{32}$/);
    expect(input.redirect).toBe("manual");
    expect(headers.get("authorization")).toBe("Bearer fixture-token");
    const status = mode === "refused" ? 409 : 200;
    const body = JSON.stringify(
      mode === "refused"
        ? { error: { code: "version-skew" } }
        : { acknowledgement: 17 },
    );
    if (mode === "unsigned") return new Response(body, { status });
    const author = mode === "other-key" ? otherKey : key;
    const message = signedBody(
      mode === "other-nonce" ? "unrelated-to-this-request" : nonce,
      mode === "wrong-status" ? 201 : status,
      body,
    );
    const signature = sign(null, Buffer.from(message), author.privateKey);
    return new Response(body, {
      status,
      headers: {
        [KEY_HEADER]: author.encoded,
        [SIGNATURE_HEADER]: signature.toString("base64url"),
      },
    });
  };
  return fetchImpl as unknown as typeof fetch;
}

async function call(mode: Parameters<typeof fetchAnswer>[0]) {
  const failures: (string | null)[] = [];
  const result = await withLedgerWriter(
    (row) => failures.push(row.failure ?? null),
    () =>
      callHub(
        target,
        "hello",
        {},
        {
          credential: "fixture-token",
          fetchImpl: fetchAnswer(mode),
          governor: budgetGovernor(memoryBudgetStore()),
        },
      ),
  );
  return { result, failures };
}

test("a hub answer must match the pinned key, the request nonce and the status", async () => {
  expect(await call("valid")).toEqual({
    result: {
      ok: true,
      value: { body: { acknowledgement: 17 }, fingerprint: key.fingerprint },
    },
    failures: [null],
  });
  for (const mode of [
    "unsigned",
    "other-key",
    "other-nonce",
    "wrong-status",
  ] as const) {
    expect(await call(mode)).toMatchObject({
      result: { ok: false, failure: { code: "unreachable" } },
      failures: ["unreachable"],
    });
  }
});

test("a signed refusal carries the bounded protocol code through the governed transport", async () => {
  expect(await call("refused")).toMatchObject({
    result: {
      ok: false,
      failure: { code: "invalid", protocolCode: "version-skew" },
    },
    failures: ["invalid"],
  });
});

test("a request carrying a credential needs a pin and a protected origin", async () => {
  const fetchImpl = fetchAnswer("valid");
  for (const badTarget of [
    { url: "http://hub.internal", fingerprint: key.fingerprint },
    { url: target.url },
    {
      url: "https://login:password@hub.internal",
      fingerprint: key.fingerprint,
    },
  ]) {
    expect(
      await callHub(
        badTarget,
        "hello",
        {},
        { fetchImpl, credential: "fixture-token" },
      ),
    ).toMatchObject({ ok: false, failure: { code: "invalid" } });
  }
});

test("a dispatch read gives up promptly when its local budget is locked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-read-budget-"));
  const path = join(dir, "budget.sqlite");
  const initialized = openDatabase({ path, migrations: BUDGET_MIGRATIONS });
  if (!initialized.ok) throw new Error(initialized.failure.reason);
  const writer = new Database(path);
  writer.run("BEGIN IMMEDIATE");
  try {
    let sent = false;
    const began = performance.now();
    const result = await withLedgerPath(path, () =>
      callHub(
        target,
        "read",
        {},
        {
          readRepository: "example/repo",
          timeoutMs: 50,
          fetchImpl: (() => {
            sent = true;
            throw new Error("this request should be refused before sending");
          }) as unknown as typeof fetch,
        },
      ),
    );
    expect(performance.now() - began).toBeLessThan(500);
    expect(sent).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      failure: {
        code: "unreachable",
        reason: expect.stringContaining("local request budget was busy"),
      },
    });
  } finally {
    writer.close();
    closeDatabase(path);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
