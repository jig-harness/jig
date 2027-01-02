// Scope: an agent's own token with narrow rights, and the one description of
// what a token can ask. Ada, who may do everything, makes a token that only
// reads one repository. It is asked on every route that the Hub mounts, and
// gives nothing beyond that repository. Exporting and setting up teams take a
// right that whoever makes the token asks for by name.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { parseHubArgs } from "../../packages/harness/src/hub/arguments.ts";
import {
  createViewerAuthority,
  sha256,
} from "../../packages/hub/src/core/viewer/authority.ts";
import type {
  LiveViewerGrant,
  ViewerTokenDirectory,
  ViewerTokenRecord,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { viewerCommands } from "../../packages/hub/src/program/viewer-commands.ts";
import { createViewerOperations } from "../../packages/hub/src/viewer/operations.ts";
import {
  type ListenerRoute,
  selectRoute,
} from "../../packages/hub/src/server/routes.ts";
import { apiDescription } from "../../packages/protocol/generated/contract/api-description.ts";
import { cli } from "../../packages/protocol/src/bindings/cli.ts";
import { tokenCalls } from "../../packages/protocol/src/bindings/token.ts";
import { boundedString } from "../../packages/protocol/src/rolling-upgrade/shape.ts";
import {
  type BESIDE_ROUTES,
  isTokenCall,
  type Named,
  type TOKEN_ONLY_ROUTES,
  tokenMay,
} from "../../packages/protocol/src/token-calls.ts";
import { TOPIC_ROUTES } from "../../packages/protocol/src/topic-calls.ts";
import {
  enrollmentScratch,
  openHub,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  CANARY,
  HIDDEN_PULL,
  HOST_LABEL,
  openCompany,
} from "./hub-two-people-fixture.ts";
import {
  ABSENT,
  kept,
  messageFor,
  questionsAbout,
  ROUTES,
  wayOf,
} from "./hub-viewer-questions.ts";
import {
  ask,
  asAlice,
  bearer,
  browser,
  frame,
  hello,
  HOUR,
  issue,
  refreshOf,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import {
  HIDDEN,
  ISSUE,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const RIGHTS = ["hub.export", "teams.configure"] as const;
const ALL = [
  "work.read",
  "work.operate",
  "work.merge",
  "health.read",
  "fleet.read",
  "fleet.admin",
  ...RIGHTS,
] as const;
const everything = {
  ...terms,
  capabilities: ALL,
  forgeLogin: "alice-github",
  fleetScope: "all",
} as const;

type Description = {
  readonly paths: Readonly<
    Record<string, Readonly<Record<string, DescribedCall>>>
  >;
  readonly components: {
    readonly schemas: Readonly<Record<string, object>>;
  };
};
interface DescribedCall {
  readonly operationId: string;
  readonly "x-jig-needs-one-of": readonly string[];
  readonly requestBody?: Content;
  readonly responses: Readonly<Record<"200" | "default", Content>>;
}
interface Content {
  readonly content: { "application/json": { schema: object } };
}

/** One request with this token at a route of the listener for tokens. */
async function send(
  hub: TestHub,
  headers: Record<string, string>,
  method: string,
  path: string,
  message: object,
) {
  const response = await fetch(`${hub.listeners.feed.origin}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(method === "GET" ? {} : { body: JSON.stringify(message) }),
  });
  const body = await response.text();
  const code = /"code":"([^"]+)"/.exec(body.replaceAll("\\", ""))?.[1];
  return { status: response.status, body, code };
}

async function describedBy(hub: TestHub, headers: Record<string, string>) {
  const { status, body } = await send(
    hub,
    headers,
    "POST",
    "/feed/api",
    frame("api.describe", {}),
  );
  expect({ status, body: status === 200 ? "" : body }).toEqual({
    status: 200,
    body: "",
  });
  const description = JSON.parse(body).payload.description as Description;
  const calls = Object.entries(description.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, call]) => ({
      path,
      method: method.toUpperCase(),
      call,
    })),
  );
  return { description, calls };
}

/** What a browser asks about itself. */
const OWN_DEVICE = ["push.subscribe", "push.unsubscribe"];
const READS = ["200", "404 not-found"] as const;
const NO = "403 outside-scope";
/** What a token that reads one repository is told on each call, there and in
 * another repository. Every call that is not here refuses it. */
const NARROW: Readonly<Record<string, readonly [own: string, hidden: string]>> =
  {
    "api.describe": ["200", "200"],
    "hub.version": ["200", "200"],
    "viewer.token.list": ["200", "200"],
    // It names no token that this one may end.
    "viewer.token.revoke": ["404 not-found", "404 not-found"],
    "viewer.snapshot": ["200", "200"],
    "viewer.changes": ["200", "200"],
    "work.list": ["200", "200"],
    "work.show": READS,
    "work.rounds": ["200", NO],
    "inbox.list": ["200", "200"],
    // The installed Hub serves neither to anyone.
    "request.show": ["404 not-found", "404 not-found"],
    "thread.get": ["404 not-found", "404 not-found"],
  };

test("a token that reads one repository does nothing else on any route, whatever its owner may", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCompany(scratch);
  const { hub, ada, runner } = scene;
  await hub.admin.allowViewer({
    ...everything,
    viewer: ada.name(),
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  const made = async (tokenClass: string) => {
    const { status, payload } = await ada.ask("viewer.token.issue", {
      ...issue(`agent-${tokenClass}`, { tokenClass }).payload,
      repositories: [WIDGETS.repoId],
    });
    assert.equal(status, 200, JSON.stringify(payload));
    return bearer(payload.token);
  };
  const cliToken = await made("human-cli");
  const mcpToken = await made("human-mcp");
  const facts = [
    SECRETS.repoId,
    HIDDEN,
    HIDDEN_PULL,
    CANARY.issue,
    CANARY.pull,
    runner.hostId,
    HOST_LABEL,
  ];
  // Also the routes that only a page has, which a token can send to as well.
  const routes = ROUTES.filter(({ listener }) => listener === "feed");
  const headersOf = (path: string) => (path === "/mcp" ? mcpToken : cliToken);
  const snapshot = routes.find(({ route }) => route.name === "viewer.snapshot");
  assert(snapshot);
  const seen = await send(
    hub,
    cliToken,
    "POST",
    snapshot.path,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  const cursor = /"cursor":"([^"]+)/.exec(seen.body)?.[1] ?? "";
  const cursors = Object.fromEntries(
    routes.map((at) => [wayOf(at), at.route.audience === "mcp" ? "" : cursor]),
  );
  async function sweep(names: typeof ABSENT, index: 0 | 1) {
    const before = kept(hub);
    const told: Record<string, string> = {};
    const expected: Record<string, string> = {};
    const questions = [
      ...questionsAbout(
        names,
        cursors,
        routes.filter(({ route }) => !OWN_DEVICE.includes(route.name)),
      ),
      ...routes
        .filter(({ route }) => OWN_DEVICE.includes(route.name))
        .map((at) => ({ at, payload: {}, label: at.route.name })),
    ];
    for (const { at, payload, label } of questions) {
      const { name } = at.route;
      const message =
        name === "viewer.hello"
          ? frame(name, { clientKind: "cli", protocolVersions: [1] })
          : messageFor(at, payload);
      const headers = headersOf(at.path);
      const answer = await send(hub, headers, at.method, at.path, message);
      told[label] = `${answer.status} ${answer.code ?? ""}`.trim();
      expected[label] =
        name === "viewer.hello" ? "200" : (NARROW[name]?.[index] ?? NO);
      expect({
        label,
        facts: facts.filter((fact) => answer.body.includes(fact)),
      }).toEqual({ label, facts: [] });
    }
    expect(told).toEqual(expected);
    expect(kept(hub)).toEqual(before);
    return Object.keys(told).length;
  }
  const own = {
    ...ABSENT,
    issue: ISSUE,
    pull: PULL,
    repository: WIDGETS.repoId,
  };
  const hidden = {
    ...ABSENT,
    issue: HIDDEN,
    pull: HIDDEN_PULL,
    repository: SECRETS.repoId,
  };
  // Every route of the listener was asked, and each more than nothing.
  expect(await sweep(own, 0)).toBeGreaterThanOrEqual(routes.length);
  await sweep(hidden, 1);

  // Where people sign in, a token opens nothing.
  for (const { method, path, route } of ROUTES.filter(
    ({ listener }) => listener === "auth",
  )) {
    const response = await fetch(`http://localhost${path}`, {
      method,
      unix: join(scratch.directory, "auth.sock"),
      headers: { "Content-Type": "application/json", ...cliToken },
      ...(method === "GET"
        ? {}
        : { body: JSON.stringify(frame(route.name, {})) }),
    });
    await response.body?.cancel();
    expect({ path, status: response.status }).toEqual({
      path,
      status: path.startsWith("/feed/merge/") ? 403 : 401,
    });
  }
}, 60_000);

test("a call is refused to every token until somebody decides about it", () => {
  const all = {
    kind: "bearer",
    id: "agent",
    capabilities: ALL,
  } as const;
  const route = (name: string, capabilities?: readonly string[]) =>
    ({
      audience: "cli",
      name,
      contract: {
        name,
        opIds: [],
        endpoints: [],
        version: 1,
        idempotencyClass: "read-idempotent",
        ...(capabilities ? { capabilities } : {}),
        request: { kind: name, check: () => true },
        replies: [],
        deliveries: [],
      },
    }) satisfies ListenerRoute;
  const asked = (one: ListenerRoute) =>
    selectRoute([one], all, "/feed/any", frame(one.name, {}), new Set());
  for (const one of [
    route("new.call", ["work.read"]),
    route("new.call"),
    // Decided as one that needs a capability, and then it names none.
    route("work.list"),
    // A name that every object has is no decision.
    route("constructor", ["work.read"]),
    route("viewer.token.issue"),
    route("viewer.token.refresh"),
  ])
    expect(() => asked(one)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({ code: "outside-scope" }),
      }),
    );
  for (const one of [route("work.list", ["work.read"]), route("api.describe")])
    expect(asked(one)).toBe(one);
  // Decided, and still only for a token that holds what the call names.
  const read = { name: "work.list", capabilities: ["work.read"] } as const;
  expect(tokenMay(read, ["health.read", "work.read"])).toBe(true);
  expect(tokenMay(read, ["health.read"])).toBe(false);
});

test("the types ask for a decision about every new call", () => {
  // Each line stops compiling when its list would pass without the decision.
  type Passes<Calls, Given> =
    Given extends Record<Named<Calls>, string> ? true : false;
  const decided: Passes<{ "work.list": 1 }, { "work.list": "never" }> = true;
  const undecided: Passes<
    { "work.list": 1; "new.call": 1 },
    { "work.list": "never" }
  > = false;
  const unnamed: Passes<Record<string, 1>, { "work.list": "never" }> = false;
  type Beside = typeof BESIDE_ROUTES & typeof TOKEN_ONLY_ROUTES;
  const literal: string extends keyof Beside ? false : true = true;
  expect([decided, undecided, unnamed, literal]).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

test("the private feed asks the same list before it reads", async () => {
  let reads = 0;
  type Parts = Parameters<typeof createViewerOperations>;
  const operate = createViewerOperations(
    {
      "work.list": () => {
        reads += 1;
        return { ok: false, code: "not-found", reason: "none" };
      },
    } as unknown as Parts[0],
    {} as Parts[1],
    () => 0,
  );
  const codeFor = async (route: string, capabilities: readonly string[]) => {
    const answer = await operate(
      route,
      frame(route, {}) as unknown as Parameters<typeof operate>[1],
      {
        access: { capabilities },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof operate>[2],
    );
    return answer.ok ? "ok" : answer.code;
  };
  expect(await codeFor("work.list", ["health.read"])).toBe("outside-scope");
  expect(await codeFor("viewer.token.issue", ALL)).toBe("outside-scope");
  expect(reads).toBe(0);
  expect(await codeFor("work.list", ["work.read"])).toBe("not-found");
  expect(reads).toBe(1);
});

test("the Hub describes every call that a token can make, and no other", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const { token } = await hub.admin.issueToken({
    viewer: terms.viewer,
    tokenClass: "human-cli",
    label: "agent",
    lifetimeMs: HOUR,
  });
  const { description, calls } = await describedBy(hub, bearer(token));
  const line = (
    method: string,
    path: string,
    name: string,
    needs: readonly string[] = [],
  ) => `${method} ${path} ${name} ${needs.join()}`;
  const mounted = ROUTES.filter((at) => wayOf(at) === "feed cli");
  expect(
    calls
      .map(({ method, path, call }) =>
        line(method, path, call.operationId, call["x-jig-needs-one-of"]),
      )
      .toSorted(),
  ).toEqual(
    mounted
      .filter(({ route }) => isTokenCall(route.contract))
      .map(({ method, path, route }) =>
        line(method, path, route.name, route.contract.capabilities),
      )
      .toSorted(),
  );
  // What is mounted and left out is what only a person's session does.
  expect(
    mounted
      .filter(({ route }) => !isTokenCall(route.contract))
      .map(({ route }) => route.name)
      .toSorted(),
  ).toEqual(["viewer.token.issue", "viewer.token.refresh"]);

  // Each schema stands on its own, takes the question and takes the answer.
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const taken = (schema: object, value: unknown) =>
    ajv.validate({ ...schema, components: description.components }, value) ||
    ajv.errorsText();
  const questions = questionsAbout(
    { ...ABSENT, repository: WIDGETS.repoId },
    { "feed cli": "abc" },
    mounted,
  );
  for (const { method, path, call } of calls) {
    const { operationId: name, requestBody, responses } = call;
    const asked = questions.filter(({ at }) => at.route.name === name);
    expect({ name, asked: asked.length > 0 }).toEqual({ name, asked: true });
    for (const { at, payload } of asked) {
      const message = messageFor(at, payload);
      if (requestBody) {
        const { schema } = requestBody.content["application/json"];
        expect([name, taken(schema, message)]).toEqual([name, true]);
        expect([name, taken(schema, { ...message, more: 1 })]).not.toEqual([
          name,
          true,
        ]);
      }
      const answer = await send(hub, bearer(token), method, path, message);
      const { schema } =
        responses[answer.status === 200 ? "200" : "default"].content[
          "application/json"
        ];
      expect([name, taken(schema, JSON.parse(answer.body))]).toEqual([
        name,
        true,
      ]);
    }
  }

  // A page and the front have no use for it, and are not told.
  expect(
    await ask(
      hub,
      "feed",
      "/feed/api",
      await browser(hub),
      frame("api.describe", {}),
    ),
  ).toEqual(refused(403, "outside-scope"));
}, 30_000);

test("the description refuses no text that the Hub takes, and says what it can't check", () => {
  const words = JSON.stringify(apiDescription);
  expect([
    words.includes("bytes in UTF-8, so fewer characters"),
    words.includes("3 to 256 UTF-16 code units"),
  ]).toEqual([true, true]);
  // One face is two units for the Hub, and one character for a schema.
  const face = "\u{1F600}";
  const reader = boundedString(3, 6);
  assert(reader.schema);
  const allows = new Ajv2020().compile(reader.schema());
  const verdict = (value: string) => [reader(value, "").ok, allows(value)];
  for (const value of ["abc", "abcdef", `${face}a`, face.repeat(3)])
    expect([value, ...verdict(value)]).toEqual([value, true, true]);
  for (const value of ["", "a", "abcdefg", face.repeat(7)])
    expect([value, ...verdict(value)]).toEqual([value, false, false]);
});

test("inbox.post describes how to ask a new question", () => {
  const paths = apiDescription.paths as Record<string, unknown>;
  const post = JSON.stringify(paths["/feed/inbox"]);
  expect(post).toContain("Use question only to repeat an old question.");
  expect(post).toContain("jig decision ask");
});

test("jig hub reaches every described call", async () => {
  const described = Object.keys(tokenCalls.routes).toSorted();
  expect(described).toContain("api.describe");
  expect(described.length).toBeGreaterThan(20);
  expect(
    Object.keys(cli.routes).filter((name) => !described.includes(name)),
  ).toEqual(["viewer.token.issue", "viewer.token.refresh"]);
  const mounted = ROUTES.filter((at) => wayOf(at) === "feed cli");
  const reached = new Set<string>();
  for (const { at, payload } of questionsAbout(
    ABSENT,
    { "feed cli": "abc" },
    mounted,
  )) {
    const { name, contract } = at.route;
    const args = contract.request
      ? ["call", name, "--payload", JSON.stringify(payload)]
      : ["call", name];
    const parsed = parseHubArgs(args);
    if (parsed.kind === "call") reached.add(parsed.route);
    // `jig hub call` would print a lead's key, so it names their own commands.
    if (Object.hasOwn(TOPIC_ROUTES, name)) {
      expect(parsed).toMatchObject({
        kind: "invalid",
        error: { payload: { reason: expect.stringContaining("jig topic") } },
      });
      reached.add(name);
    }
  }
  expect([...reached].toSorted()).toEqual(described);
  expect(parseHubArgs(["api"])).toMatchObject({
    kind: "call",
    route: "api.describe",
  });
  for (const args of [
    ["call"],
    ["call", "viewer.token.issue"],
    ["call", "merge.wish", "--payload", "{}"],
    ["call", "constructor"],
  ])
    expect(parseHubArgs(args)).toMatchObject({
      kind: "invalid",
      error: {
        payload: {
          code: "invalid-request",
          reason: "Unknown Hub command. See jig hub --help.",
        },
      },
    });
  expect(parseHubArgs(["call", "work.list", "more"])).toMatchObject({
    kind: "invalid",
    error: { payload: { code: "invalid-request" } },
  });
});

test("a token exports or configures teams only when it was asked for by name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(everything);
  const command = (input: object) =>
    viewerCommands.token?.(hub.admin, {
      viewer: terms.viewer,
      tokenClass: "human-cli",
      label: "agent",
      hours: 1,
      ...input,
    }) as ReturnType<typeof hub.admin.issueToken>;
  const plain = await command({});
  // Neither of the two, nor what no token holds.
  expect(plain.capabilities).toEqual([
    "fleet.read",
    "health.read",
    "work.operate",
    "work.read",
  ]);
  const narrow = await command({
    capabilities: ["hub.export", "work.read"],
    repositories: ["sample/widgets"],
  });
  expect(narrow).toMatchObject({
    capabilities: ["hub.export", "work.read"],
    repositories: ["sample/widgets"],
  });
  expect((await hello(hub, bearer(narrow.token), "cli")).payload).toMatchObject(
    { capabilities: ["hub.export", "work.read"] },
  );
  expect(hub.admin.viewers()[0]?.tokens).toContainEqual(
    expect.objectContaining({
      tokenId: narrow.tokenId,
      capabilities: ["hub.export", "work.read"],
    }),
  );
  for (const input of [
    { capabilities: [] },
    { capabilities: ["everything"] },
    { capabilities: "work.read" },
    { repositories: ["Not A Repository"] },
    { repositories: [] },
  ])
    expect(() => command(input)).toThrow(
      /^invalid (capabilities|repositories)$/,
    );
  // Setting up teams is not in a token that was asked for nothing by name,
  // though its person may. By name it is, beside the right to see machines.
  expect(
    await command({ capabilities: ["fleet.read", "teams.configure"] }),
  ).toMatchObject({ capabilities: ["fleet.read", "teams.configure"] });
  await expect(
    command({ repositories: ["sample/secrets"] }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });

  // The same in a browser. No token merges or administers.
  const alice = await browser(hub);
  const page = async (key: string, capabilities: readonly string[]) =>
    await tokens(hub, alice, "issue", issue(key, { capabilities }));
  const named = ["fleet.read", ...RIGHTS];
  expect(await page("named", named)).toMatchObject({
    status: 200,
    payload: { capabilities: named },
  });
  for (const never of ["work.merge", "fleet.admin"]) {
    expect(await page(never, ["work.read", never])).toEqual(
      refused(403, "outside-scope"),
    );
    await expect(command({ capabilities: [never] })).rejects.toMatchObject({
      failure: { code: "outside-scope" },
    });
  }

  // A replacement has what its token had, though its owner has more.
  const reads = await page("reads", ["work.read"]);
  const next = await tokens(
    hub,
    alice,
    "refresh",
    refreshOf(reads.payload.tokenId, "next"),
  );
  expect(next).toMatchObject({
    status: 200,
    payload: { capabilities: ["work.read"] },
  });
  // One from before this was decided hands on none of what no token holds.
  const old = await command({});
  storeWork(hub, (db) => {
    const { changes } = db.run(
      "UPDATE credential SET scope_body=json_set(scope_body,'$.capabilities',json(?)) WHERE credential_id=?",
      [
        JSON.stringify([...old.capabilities, "work.merge", "fleet.admin"]),
        old.tokenId,
      ],
    );
    expect(changes).toBe(1);
  });
  expect(
    await tokens(hub, alice, "refresh", refreshOf(old.tokenId, "old")),
  ).toMatchObject({
    status: 200,
    payload: { capabilities: old.capabilities },
  });
  // And its owner may not ask for more than they have.
  await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  const reader = await browser(hub);
  for (const right of RIGHTS)
    expect(
      await tokens(
        hub,
        reader,
        "issue",
        issue(`wide-${right}`, { capabilities: [right] }),
      ),
    ).toEqual(refused(403, "outside-scope"));
}, 30_000);

test("setting up teams is for a person who sees the whole fleet, and a service may export", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const teams = ["fleet.read", "teams.configure"] as const;
  const bot = "service:bot";
  for (const wrong of [
    { viewer: bot, capabilities: teams, fleetScope: "all" },
    { capabilities: teams, fleetScope: "none" },
    { capabilities: ["work.read", "teams.configure"], fleetScope: "all" },
  ] as const)
    await expect(
      hub.admin.allowViewer({ ...terms, ...wrong }),
    ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: teams,
    fleetScope: "all",
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: bot,
    capabilities: ["work.read", "work.operate", "hub.export"],
  });
  const service = (capabilities?: ("work.operate" | "hub.export")[]) =>
    hub.admin.issueToken({
      viewer: bot,
      tokenClass: "service-read",
      label: "export",
      lifetimeMs: HOUR,
      capabilities,
    });
  expect((await service()).capabilities).toEqual(["work.read"]);
  const { token } = await service(["hub.export"]);
  expect((await hello(hub, bearer(token), "cli")).payload).toMatchObject({
    capabilities: ["hub.export"],
  });
  await expect(service(["work.operate"])).rejects.toMatchObject({
    failure: { code: "outside-scope" },
  });
}, 30_000);

test("a right taken from the person ends the call under way and every later one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const exporter = {
    ...terms,
    capabilities: ["work.read", "hub.export"],
  } as const;
  await hub.admin.allowViewer(exporter);
  const { token, tokenId } = await hub.admin.issueToken({
    viewer: terms.viewer,
    tokenClass: "human-cli",
    label: "agent",
    lifetimeMs: HOUR,
    capabilities: ["work.read", "hub.export"],
  });
  const agent = bearer(token);
  const holds = async () =>
    (await hello(hub, agent, "cli")).payload as unknown as {
      capabilities: readonly string[];
    };
  const held = async () => {
    const { payload } = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      agent,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    const { cursor } = payload as unknown as { cursor: string };
    let ended = false;
    const poll = ask(
      hub,
      "feed",
      "/feed/changes",
      agent,
      frame("viewer.changes", { cursor, waitMs: 25_000 }),
    ).finally(() => {
      ended = true;
    });
    await Bun.sleep(150);
    assert(!ended, "the call waits");
    return poll;
  };
  const startedAt = performance.now();
  expect((await holds()).capabilities).toEqual(["hub.export", "work.read"]);
  const narrowed = held();
  const first = await Promise.all([
    narrowed,
    Bun.sleep(400).then(() =>
      hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] }),
    ),
  ]);
  expect(JSON.stringify(first[0])).toMatch(/grant-narrowed|grant-changed/);
  expect((await holds()).capabilities).toEqual(["work.read"]);
  // Given again, the token has what it named. It named no more than that.
  await hub.admin.allowViewer(everything);
  expect((await holds()).capabilities).toEqual(["hub.export", "work.read"]);

  const second = await Promise.all([
    held(),
    Bun.sleep(400).then(() => hub.admin.revokeToken({ tokenId })),
  ]);
  expect(second[0].status).toBe(401);
  expect(await hello(hub, agent, "cli")).toEqual(refused(401, "token-revoked"));
  // Well before the time that the calls would have waited.
  expect(performance.now() - startedAt).toBeLessThan(20_000);
}, 40_000);

test("a token from before this was decided neither merges nor administers", async () => {
  const now = 1_800_000_000_000;
  const later = now + HOUR;
  async function accessOf(principalKind: "human" | "service") {
    const grant = {
      principalId: "one",
      principalKind,
      grantRevision: 1,
      scopeDigest: "",
      capabilities: ALL,
      repositories: [WIDGETS.repoId],
      fleetScope: "all",
      expiresAtMs: later,
    } as const satisfies LiveViewerGrant;
    const token: ViewerTokenRecord = {
      tokenId: "1".repeat(32),
      secretHash: await sha256("secret"),
      tokenClass: principalKind === "human" ? "human-cli" : "service-read",
      label: "old",
      principalId: "one",
      repositories: [WIDGETS.repoId],
      capabilities: ALL,
      createdAtMs: now,
      expiresAtMs: later,
      renewedUntilMs: later,
      revokedAtMs: null,
      grantRevision: 1,
    };
    const directory = {
      find: async () => ({
        ok: true,
        value: { token, grant, teamIds: [], visibleHostIds: [] },
      }),
    } as unknown as ViewerTokenDirectory;
    const access = await createViewerAuthority(
      "hub",
      directory,
      () => now,
    ).authorize("Bearer secret", "cli", new AbortController().signal);
    assert(access.ok);
    return access.value.capabilities;
  }
  expect(await accessOf("human")).toEqual([
    "fleet.read",
    "health.read",
    "hub.export",
    "teams.configure",
    "work.operate",
    "work.read",
  ]);
  expect(await accessOf("service")).toEqual([
    "fleet.read",
    "health.read",
    "hub.export",
    "work.read",
  ]);
});

test("a viewer without the two rights is told nothing that an earlier reader does not know", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer({
    ...everything,
    capabilities: ALL.filter((one) => !RIGHTS.some((right) => right === one)),
  });
  const known = [
    "fleet.admin",
    "fleet.read",
    "health.read",
    "work.merge",
    "work.operate",
    "work.read",
  ];
  expect((await hello(hub, asAlice)).payload).toMatchObject({
    capabilities: known,
  });
}, 30_000);
