import { describe, expect, test } from "bun:test";
import type { BrowserCalls } from "../../src/bindings/browser.ts";
import {
  type AudienceBinding,
  createClient,
  type Peer,
  readDelivery,
  readReply,
  readRequest,
  type Wire,
  writeReply,
  writeRequest,
} from "../../src/contract/binding-runtime.ts";
import {
  BINDINGS,
  type BindingDeclaration,
} from "../../src/contract/bindings.ts";
import { DOCUMENTS, registry } from "../../src/contract/index.ts";
import { bindingPlan } from "./bindings.ts";
import { contractChecks, contractOutputs } from "./outputs.ts";
import { runtimeBinding } from "./runtime-binding.ts";

const PEER: Peer = { versions: [1], capabilities: ["work.read"] };

const plan = (decls: readonly BindingDeclaration[] = BINDINGS) =>
  bindingPlan(DOCUMENTS, registry, decls);

const browserPlan = plan().bindings.find(
  (b) => b.declaration.name === "browser",
);
if (browserPlan === undefined)
  throw new Error("the plan holds no browser binding");
const browser: AudienceBinding<BrowserCalls> = runtimeBinding(
  browserPlan,
  contractChecks(DOCUMENTS),
) as AudienceBinding<BrowserCalls>;

const declared = (
  name: string,
  change: Partial<BindingDeclaration>,
): BindingDeclaration[] =>
  BINDINGS.map((d) => (d.name === name ? { ...d, ...change } : d));

test("the declarations give each audience its binding and no problem", () => {
  const { bindings, problems } = plan();
  expect(problems).toEqual([]);
  expect(bindings.map((b) => b.declaration.name)).toEqual([
    "browser",
    "host",
    "integration",
    "cli",
    "mcp",
    "worker",
    "admin",
  ]);
  for (const b of bindings) expect(b.routes.length).toBeGreaterThan(0);
});

const listenersOf = (name: string) =>
  [
    ...new Set(
      plan()
        .bindings.find((b) => b.declaration.name === name)
        ?.routes.flatMap((r) => r.endpoints.map((e) => e.listener)),
    ),
  ].sort();

test("the browser binding holds no host, local or webhook route", () => {
  const routes = plan().bindings.find(
    (b) => b.declaration.name === "browser",
  )?.routes;
  expect(listenersOf("browser")).toEqual(["auth", "feed"]);
  for (const route of routes ?? [])
    for (const e of route.endpoints) expect(e.path).not.toStartWith("/v1/");
});

test("the CLI reads the feed and leaves the operator commands to the admin binding", () => {
  expect(listenersOf("cli")).toEqual(["feed"]);
  expect(listenersOf("admin")).toEqual(["local"]);
});

describe("the generator refuses", () => {
  test("a browser binding that admits the host listener", () => {
    const { problems } = plan(
      declared("browser", { listeners: ["feed", "auth", "host"] }),
    );
    expect(problems.join("\n")).toContain(
      "binding browser admits the host listener it must never reach",
    );
  });

  test("a binding naming an operation the registry does not hold", () => {
    const { problems } = plan(declared("host", { exclude: ["OP-HOST-99"] }));
    expect(problems.join("\n")).toContain(
      "binding host names OP-HOST-99, which the registry does not hold",
    );
  });

  test("a message-bearing route no binding admits", () => {
    const { problems } = plan(BINDINGS.filter((d) => d.name !== "worker"));
    expect(problems.join("\n")).toContain(
      "OP-WORK-02 pickup.execute (stdio on local, dispatcher-to-worker) carries messages but no binding admits it",
    );
  });

  test("a message without a kind on a client listener that is not listed as unbound", () => {
    const reg = {
      ...registry,
      operations: registry.operations.map((op) => {
        if (op.opId !== "OP-VIEW-02") return op;
        const { requestKind: _, ...rest } = op;
        return rest;
      }),
    };
    const { problems } = bindingPlan(DOCUMENTS, reg, BINDINGS);
    expect(problems.join("\n")).toContain(
      "OP-VIEW-02 names viewer.schema.json#/$defs/",
    );
    expect(problems.join("\n")).toContain("without a message kind");
  });

  test("two routes of one binding sharing a name with different messages", () => {
    const merged = declared("host", { exclude: [] });
    const reg = {
      ...registry,
      operations: registry.operations.map((op) =>
        op.opId === "OP-SRC-05" ? { ...op, requestKind: "host.status" } : op,
      ),
    };
    const { problems } = bindingPlan(DOCUMENTS, reg, merged);
    expect(problems.join("\n")).toContain(
      "both name the route host.status with different messages",
    );
  });

  test("two body-less routes of one binding sharing an endpoint", () => {
    const health = registry.operations.find((op) => op.opId === "OP-ID-12");
    if (health === undefined) throw new Error("the registry has no OP-ID-12");
    const reg = {
      ...registry,
      operations: [
        ...registry.operations,
        { ...health, opId: "OP-TEST-01", kind: "health.probe" },
      ],
    };
    const { problems } = bindingPlan(DOCUMENTS, reg, BINDINGS);
    expect(problems.join("\n")).toContain(
      "both serve body-less calls at GET /health on feed",
    );
  });
});

test("each binding module imports only the validators its routes name", () => {
  const outputs = contractOutputs(DOCUMENTS, registry);
  for (const { declaration, routes } of plan().bindings) {
    const text = outputs.get(`contract/bindings/${declaration.name}.ts`);
    if (text === undefined)
      throw new Error(`no generated ${declaration.name} binding`);
    const runtime = [
      ...text.matchAll(/^import (?!type )[^;]* from "([^"]+)";/gm),
    ]
      .map((m) => m[1] as string)
      .sort();
    const named = [
      ...new Set(
        routes.flatMap((r) =>
          [
            ...(r.request ? [r.request] : []),
            ...r.replies,
            ...r.deliveries,
          ].map((m) => {
            const [file = "", def = ""] = m.schemaRef.split("#/$defs/");
            return `../validators/${file.replace(".schema.json", "")}/${def}.js`;
          }),
        ),
      ),
    ].sort();
    expect(runtime).toEqual(named);
  }
});

/** A binding with one call and one delivery whose checks accept any message of their kind. */
const toy: AudienceBinding<{
  "toy.call": {
    request: { kind: string; v: number; n: number };
    reply: unknown;
  };
  "toy.note": { request: { kind: string; v: number }; reply: undefined };
}> = {
  name: "toy",
  routes: {
    "toy.call": {
      name: "toy.call",
      opIds: ["OP-TOY-01"],
      endpoints: [
        {
          method: "POST",
          path: "/toy",
          listener: "feed",
          direction: "client-to-hub",
        },
      ],
      version: 1,
      idempotencyClass: "read-idempotent",
      capabilities: ["work.read"],
      request: {
        kind: "toy.call",
        check: (v) => (v as { n?: unknown }).n === 1,
      },
      replies: [{ kind: "toy.done", check: () => true }],
      deliveries: [],
    },
    "toy.event": {
      name: "toy.event",
      opIds: ["OP-TOY-02"],
      endpoints: [
        {
          method: "POST",
          path: "/toy",
          listener: "feed",
          direction: "hub-to-client",
        },
      ],
      version: 1,
      idempotencyClass: "read-idempotent",
      replies: [],
      deliveries: [{ kind: "toy.event", check: () => true }],
    },
    "toy.note": {
      name: "toy.note",
      opIds: ["OP-TOY-03"],
      endpoints: [
        {
          method: "POST",
          path: "/toy/note",
          listener: "feed",
          direction: "client-to-hub",
        },
      ],
      version: 1,
      idempotencyClass: "read-idempotent",
      request: { kind: "toy.note", check: () => true },
      replies: [],
      deliveries: [],
    },
  },
};

const good = { kind: "toy.call", v: 1, n: 1 };

describe("a client refuses before calling its transport", () => {
  const calls: Wire[] = [];
  const transport = async (wire: Wire) => {
    calls.push(wire);
    return JSON.stringify({ kind: "toy.done", v: 1 });
  };

  test("a route of another audience", async () => {
    calls.length = 0;
    const client = createClient(browser, PEER, transport);
    // The browser's calls have no host route, in its types as at run time.
    const hostOnly: Extract<"work.claim", keyof BrowserCalls> extends never
      ? true
      : false = true;
    expect(hostOnly).toBe(true);
    const out = await client.call(
      "work.claim" as never,
      {
        kind: "work.claim",
        v: 1,
      } as never,
    );
    expect(out).toMatchObject({ ok: false, code: "not-found" });
    expect(calls).toEqual([]);
  });

  test("a version the peer does not accept", async () => {
    calls.length = 0;
    const client = createClient(toy, { ...PEER, versions: [2] }, transport);
    expect(await client.call("toy.call", good)).toMatchObject({
      ok: false,
      code: "version-incompatible",
    });
    expect(
      await createClient(toy, PEER, transport).call("toy.call", {
        ...good,
        v: 2,
      }),
    ).toMatchObject({ ok: false, code: "version-incompatible" });
    expect(calls).toEqual([]);
  });

  test("a capability the caller was not granted", async () => {
    calls.length = 0;
    const client = createClient(toy, { versions: [1] }, transport);
    expect(await client.call("toy.call", good)).toMatchObject({
      ok: false,
      code: "outside-scope",
    });
    const hold = await createClient(browser, PEER, transport).call(
      "work.hold",
      { kind: "work.hold", v: 1 } as never,
    );
    expect(hold).toMatchObject({ ok: false, code: "outside-scope" });
    expect(calls).toEqual([]);
  });

  test("a request that fails its schema, and a listener the route is not on", async () => {
    calls.length = 0;
    const client = createClient(toy, PEER, transport);
    expect(await client.call("toy.call", { ...good, n: 2 })).toMatchObject({
      ok: false,
      code: "invalid-request",
    });
    expect(
      await createClient(toy, PEER, transport, { listener: "host" }).call(
        "toy.call",
        good,
      ),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(calls).toEqual([]);
  });

  test("and sends a request it admits", async () => {
    calls.length = 0;
    const out = await createClient(toy, PEER, transport).call("toy.call", good);
    expect(out).toMatchObject({ ok: true, name: "toy.call" });
    expect(calls).toHaveLength(1);
  });

  test("and reads nothing back from a notice, but reports an answer to one", async () => {
    const note = { kind: "toy.note", v: 1 };
    const silent = createClient(toy, PEER, async () => "");
    expect(await silent.call("toy.note", note)).toEqual({
      ok: true,
      name: "toy.note",
      message: undefined,
    });
    const answered = createClient(toy, PEER, transport);
    expect(await answered.call("toy.note", note)).toMatchObject({
      ok: false,
      code: "invalid-reply",
    });
  });
});

describe("a body-less call", () => {
  const health = { versions: [1], capabilities: ["health.read"] };

  test("is written with an empty body and read by its endpoint", () => {
    const written = writeRequest(browser, "health.check", undefined, health);
    expect(written).toMatchObject({ ok: true, wire: { body: "" } });
    if (!written.ok) return;
    expect(readRequest(browser, written.wire, health)).toEqual({
      ok: true,
      name: "health.check",
      message: undefined,
    });
  });

  test("is refused without its capability, on both sides", () => {
    expect(
      writeRequest(browser, "health.check", undefined, { versions: [1] }),
    ).toMatchObject({ ok: false, code: "outside-scope" });
    const written = writeRequest(browser, "health.check", undefined, health);
    if (!written.ok) throw new Error(written.reason);
    expect(readRequest(browser, written.wire, { versions: [1] })).toMatchObject(
      { ok: false, code: "outside-scope" },
    );
    expect(
      readRequest(browser, { ...written.wire, path: "/elsewhere" }, health),
    ).toMatchObject({
      ok: false,
      code: "not-found",
      reason: "browser serves no body-less call at GET /elsewhere on feed",
    });
  });
});

describe("a responder", () => {
  const wire = (body: unknown, path = "/toy"): Wire => ({
    method: "POST",
    path,
    listener: "feed",
    direction: "client-to-hub",
    body: JSON.stringify(body),
  });

  test("reads an admitted request and refuses everything else", () => {
    expect(readRequest(toy, wire(good), PEER)).toMatchObject({
      ok: true,
      name: "toy.call",
    });
    expect(readRequest(toy, wire(good, "/v1/work/claim"), PEER)).toMatchObject({
      ok: false,
      code: "not-found",
    });
    expect(readRequest(toy, { ...wire(good), body: "{" }, PEER)).toMatchObject({
      ok: false,
      code: "invalid-request",
    });
    expect(readRequest(toy, wire(good), { versions: [1] })).toMatchObject({
      ok: false,
      code: "outside-scope",
    });
  });

  test("refuses a request in a direction it does not read, and a writer the direction it does not send", () => {
    expect(readRequest(toy, wire(good), PEER, ["client-to-hub"])).toMatchObject(
      { ok: true },
    );
    expect(readRequest(toy, wire(good), PEER, ["hub-to-client"])).toMatchObject(
      { ok: false, code: "not-found" },
    );
    expect(
      writeRequest(toy, "toy.call", good, PEER, { direction: "hub-to-client" }),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(
      readRequest(toy, { ...wire(good), direction: "hub-to-client" }, PEER),
    ).toMatchObject({ ok: false, code: "not-found" });
  });

  test("writes only a reply or delivery its route declares", () => {
    expect(writeReply(toy, "toy.call", { kind: "toy.done" })).toMatchObject({
      ok: true,
    });
    expect(writeReply(toy, "toy.call", { kind: "toy.event" })).toMatchObject({
      ok: false,
      code: "invalid-reply",
    });
    expect(readReply(toy, "toy.call", "not json")).toMatchObject({
      ok: false,
      code: "invalid-reply",
    });
    expect(
      readDelivery(toy, "toy.event", JSON.stringify({ kind: "toy.event" })),
    ).toMatchObject({ ok: true });
    expect(writeRequest(toy, "toy.event", good, PEER)).toMatchObject({
      ok: false,
      code: "not-found",
    });
  });
});

describe("a message checked by its definition's compiled validator", () => {
  const peer: Peer = { versions: [1], capabilities: ["work.operate"] };
  const hold = {
    kind: "work.hold",
    v: 1,
    id: "req-1",
    payload: {
      workId: "work-1",
      expectedEvidenceRevision: 1,
      idempotencyKey: "key-1",
      reason: "hold it",
    },
  };
  const wire = (body: string): Wire => ({
    method: "POST",
    path: "/feed/requests/hold",
    listener: "feed",
    direction: "client-to-hub",
    body,
  });
  const unversioned = { kind: hold.kind, id: hold.id, payload: hold.payload };

  test("admits a request the definition accepts and refuses one it rejects", () => {
    expect(writeRequest(browser, "work.hold", hold, peer)).toMatchObject({
      ok: true,
    });
    expect(
      writeRequest(browser, "work.hold", { ...hold, payload: {} }, peer),
    ).toMatchObject({ ok: false, code: "invalid-request" });
    expect(
      writeReply(browser, "work.hold", { kind: "request.recorded", v: 1 }),
    ).toMatchObject({ ok: false, code: "invalid-reply" });
  });

  test("refuses a body that is not an object or has no version as invalid-request", () => {
    for (const message of [null, "not an object", [hold], unversioned])
      expect(writeRequest(browser, "work.hold", message, peer)).toMatchObject({
        ok: false,
        code: "invalid-request",
      });
    expect(
      readRequest(browser, wire(JSON.stringify(unversioned)), peer),
    ).toMatchObject({ ok: false, code: "invalid-request" });
    expect(readRequest(browser, wire("null"), peer)).toMatchObject({
      ok: false,
      code: "invalid-request",
    });
  });

  test("keeps a declared version the peer does not accept as version-incompatible", () => {
    expect(
      writeRequest(browser, "work.hold", { ...hold, v: 2 }, peer),
    ).toMatchObject({ ok: false, code: "version-incompatible" });
    expect(
      readRequest(browser, wire(JSON.stringify({ ...hold, v: 2 })), peer),
    ).toMatchObject({ ok: false, code: "version-incompatible" });
  });

  test("writing a request without a version takes precedence over peer incompatibility", () => {
    expect(
      writeRequest(browser, "work.hold", unversioned, { versions: [2] }),
    ).toMatchObject({ ok: false, code: "invalid-request" });
  });

  test("reading a request without a numeric version takes precedence over peer incompatibility", () => {
    expect(
      readRequest(browser, wire(JSON.stringify(unversioned)), {
        versions: [2],
      }),
    ).toMatchObject({ ok: false, code: "invalid-request" });
  });
});
