// Scope: the routes, tools and handlers of the installed Hub against the
// operation registry, in both directions. The controller check in tools/design
// holds the registry to a test-only skeleton. This asks the Hub that ships.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hubEndpoints,
  methodAndPath,
  readSignatures,
} from "../design/hub-controllers/signatures.ts";
import { REQUEST_DIRECTIONS } from "../design/hub-controllers/codec.ts";
import { readsQuery } from "../../packages/hub/src/server/routes.ts";
import { companySignIn } from "./hub-program-oidc.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { sendRequest, type WireRequest } from "./hub-server-wire.ts";
import {
  openSources,
  pullDelivery,
  sourcesConfig,
} from "./hub-sources-fixture.ts";

const root = join(import.meta.dirname, "../..");
/** The Hub admits no viewer in its first six minutes. */
const HOLD_MS = 360_000;
const VIEWER = "front:alice@example.com";
/** The same person, as the storage names them. */
const PRINCIPAL = "front:alice:40example.com";

/** Both viewer listeners serve the same route. */
const viewer = (route: string) => [`feed ${route}`, `auth ${route}`];

/** Operations the registry defers that the Hub already serves. Any other
 * deferred operation must stay absent. */
const AHEAD = new Set([
  "auth GET /auth/callback",
  "auth GET /auth/login",
  "auth GET /auth/me",
  "host POST /v1/merge/send",
  ...["wish", "withdraw", "show"].flatMap((name) =>
    viewer(`POST /feed/merge/${name}`),
  ),
  "feed POST /feed/inbox",
  ...viewer("POST /feed/inbox/list"),
]);

/** Routes the registry does not hold, each with the handler it calls. */
const BESIDE = new Map<string, string>([
  ["auth POST /auth/logout", "auth.session.manage"],
  ["auth POST /auth/logout-all", "auth.session.manage"],
  // The registry gives this one to the feed listener alone.
  ["auth POST /feed/inbox", "inbox.post"],
  // A person's page asks what it can name for an agent's token.
  ...viewer("POST /feed/topics/own").map((at): [string, string] => [
    at,
    "topic.own",
  ]),
  // The pages of topics are a person's.
  ...["list", "page", "question", "archive"].flatMap((name) =>
    viewer(`POST /feed/topics/${name}`).map((at): [string, string] => [
      at,
      `topic.${name}`,
    ]),
  ),
  // Only a token asks for these.
  ["feed POST /feed/api", "api.describe"],
  ["feed POST /feed/teams/list", "teams.list"],
  ["feed POST /feed/teams/history", "teams.history"],
  ["feed POST /feed/teams", "teams.create"],
  ["feed PUT /feed/teams", "teams.replace"],
  ["feed POST /feed/teams/remove", "teams.remove"],
  ["feed POST /feed/topics/read", "topic.read"],
  ["feed POST /feed/topics/wait", "topic.wait"],
  ["feed POST /feed/topics/write", "topic.write"],
  ["feed POST /feed/decisions/ask", "decision.ask"],
  ...["list", "answer", "tell", "later"].flatMap((name) =>
    ["feed", "auth"].map((listener): [string, string] => [
      `${listener} POST /feed/decisions/${name}`,
      `decision.${name}`,
    ]),
  ),
  ["feed POST /feed/tasks/write", "task.write"],
  ...["list", "done", "tell"].flatMap((name) =>
    viewer(`POST /feed/tasks/${name}`).map((at): [string, string] => [
      at,
      `task.${name}`,
    ]),
  ),
  ["feed POST /feed/export/start", "export.start"],
  ["feed POST /feed/export/page", "export.page"],
  ["host POST /v1/rollout/switch", "rollout.switch"],
  // The front brings the browser here after a consent at Atlassian.
  ["feed GET /sources/jira/callback", "jira.consent.callback"],
  ["host POST /v1/effect/sent-text", "effect.sent-text"],
  ["host POST /v1/jira-claim/facts", "jira-claim.facts"],
  ["host POST /v1/jira-claim/stop", "jira-claim.stop"],
  ...Object.entries({
    "/feed/health/caching": "health.caching",
    "/feed/health/deliveries": "health.deliveries",
    "/feed/health/stall": "health.stall",
    "/feed/health/totals": "health.totals",
    "/feed/health/use": "health.use",
    "/feed/priorities/status": "priorities.status",
    "/feed/push/config": "push.config",
    "/feed/push/subscribe": "push.subscribe",
    "/feed/push/unsubscribe": "push.unsubscribe",
    "/feed/rollout/status": "rollout.status",
    "/feed/work/diff": "work.diff",
    "/feed/work/rounds": "work.rounds",
    "/feed/working-set": "working-set",
    "/feed/write/check": "write.check",
    "/feed/write/settle": "write.settle",
  }).flatMap(([path, name]) =>
    viewer(`POST ${path}`).map((route) => [route, name] as const),
  ),
]);

/** Whether the Hub is ready, which the server says without a handler. */
const READY = "feed GET /ready";

/** Second versions of a message, on a path the registry holds. */
const SECOND_VERSIONS = ["host POST /v1/hello host.hello.v2"];
/** What the server answers itself, before it looks for a handler. */
const OWN = ["host epoch.fetch"];

/** Cutover operations whose route is mounted and that nothing answers yet: a
 * verified caller is refused with `not-found`. Whoever builds one removes it. */
const UNANSWERED = [
  ...["health.check", "host.held-state", "host.resync", "policy.sync"].map(
    (name) => `host ${name}`,
  ),
  ...["health.check", "receipt.get", "request.show", "thread.get"].flatMap(
    viewer,
  ),
];

interface Row {
  readonly status: string;
  readonly route: string;
  readonly name: string;
  readonly tool?: string;
}

/** A route with the handler and the tool it leads to. */
const wired = ({ route, name, tool }: Omit<Row, "status">) =>
  `${route} ${name}${tool === undefined ? "" : ` (${tool})`}`;
const listenerOf = (route: string) => route.split(" ")[0] ?? "";

/** Every request a Hub listener could be sent, as the registry has it. */
function registryRows(): Row[] {
  const { signatures, issues } = readSignatures(root);
  expect(issues).toEqual([]);
  return signatures.flatMap((signature) =>
    (signature.boundary === "hub" ? hubEndpoints(signature) : [])
      .filter(({ direction }) => REQUEST_DIRECTIONS.includes(direction))
      .map(({ listener, route, mcpTool }) => ({
        status: signature.status,
        route: `${listener} ${route}`,
        name:
          listener === "webhooks"
            ? (route.split("/").at(-1) ?? "")
            : signature.routeName,
        ...(mcpTool === undefined ? {} : { tool: mcpTool }),
      })),
  );
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** The paths written in the shipped program, for what its server may answer
 * before it looks at a route table. */
const pathsIn = (program: string) =>
  program.match(/(?<=["'`])\/[a-z][\w:.-]*(?:\/[\w:.-]+)*\/?(?=["'`])/gu) ?? [];

/** A lookup of a handler in the running Hub, with every route it has mounted. */
interface Lookup {
  readonly asked: string;
  readonly names: readonly string[];
  readonly routes: readonly (readonly {
    readonly method: string;
    readonly path: string;
    readonly name: string;
    readonly tool?: string;
  }[])[];
}

/** A path that only one listener serves, to know each route table by. */
const ANCHORS = {
  webhooks: "/webhooks/github",
  host: "/v1/epoch",
  feed: "/mcp",
  auth: "/auth/me",
};

/** The routes the running Hub has mounted, on each listener. */
function mountedIn([lookup]: readonly Lookup[]) {
  const tables = lookup?.routes ?? [];
  expect(tables).toHaveLength(4);
  return Object.entries(ANCHORS).flatMap(([listener, anchor]) => {
    const own = tables.filter((table) =>
      table.some(({ path }) => path === anchor),
    );
    expect(own).toHaveLength(1);
    return own.flat().map(({ method, path, ...rest }) => ({
      route: `${listener} ${method} ${path}`,
      ...rest,
    }));
  });
}

/** The handlers the running Hub has, on each listener. */
const handlersIn = (lookups: readonly Lookup[]) =>
  Object.entries({
    webhooks: "github",
    host: "epoch.fetch",
    feed: "viewer.snapshot",
    auth: "auth.session.manage",
  }).flatMap(([listener, call]) =>
    (lookups.find(({ asked }) => asked === call)?.names ?? []).map(
      (name) => `${listener} ${name}`,
    ),
  );

/** The routes a retired operation had, as its contract cases name them. */
function retiredRoutes(): string[] {
  const { cases } = JSON.parse(
    readFileSync(
      join(root, "design/hub-contract-cases/cases/identity-and-retired.json"),
      "utf8",
    ),
  ) as {
    cases: { operation: { opId: string }; request: { route: string } }[];
  };
  return cases
    .filter(({ operation }) => operation.opId === "OP-HOST-18")
    .map(({ request }) => request.route);
}

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "the installed Hub serves the registry's routes, tools and handlers and no others",
  async () => {
    await withProgram(async (program) => {
      const { cwd, config, run, serve, enrollment, clock, signIn } = program;
      await using apis = await openSources(config.instanceId);
      const overrides = {
        ...companySignIn(cwd),
        sources: sourcesConfig(cwd, apis.registry),
      };
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", overrides);
      const handlersFile = join(cwd, "handlers.jsonl");
      const start = {
        env: { ...apis.start.env, JIG_TEST_HANDLERS_FILE: handlersFile },
        preload: join(import.meta.dirname, "hub-shipped-routes-preload.ts"),
        overrides,
      };
      const lookups = () =>
        readFileSync(handlersFile, "utf8")
          .trim()
          .split("\n")
          .map((line): Lookup => JSON.parse(line));
      const rows = registryRows();
      const retired = retiredRoutes();
      expect(retired.length).toBeGreaterThan(0);
      const shipped = readFileSync(join(cwd, "hub", "main.js"), "utf8");
      clock.set(-HOLD_MS);
      await serve(async (listeners) => {
        clock.set(0);
        const send = async (listener: string, request: WireRequest) => {
          const target = new URL(listeners[listener as keyof typeof listeners]);
          const { status, bytes } = await sendRequest(target, request);
          return { status, text: bytes.toString() };
        };

        // Each mounted route leads to its own operation, and there is no other.
        const mounted = mountedIn(lookups());
        const expected = [
          ...rows
            .filter(
              ({ status, route, tool }) =>
                status === "cutover" ||
                (tool === undefined && AHEAD.has(route)),
            )
            .map(wired),
          ...[...BESIDE].map(([route, name]) => wired({ route, name })),
          ...SECOND_VERSIONS,
        ];
        expect(sorted(mounted.map(wired))).toEqual(sorted(expected));

        // The sockets answer what is mounted. The listener looks for the route
        // before it asks who calls.
        const paths = sorted([
          ...pathsIn(shipped),
          ...retired.map((route) => methodAndPath(route).path),
          ...[...mounted, ...rows].map(
            ({ route }) =>
              methodAndPath(route.slice(listenerOf(route).length + 1)).path,
          ),
        ]);
        const served: string[] = [];
        for (const listener of Object.keys(listeners))
          for (const path of paths)
            for (const method of ["GET", "POST", "PUT"] as const) {
              const { status, text } = await send(listener, {
                method,
                path: path.replaceAll(":", ""),
                ...(method === "GET" ? {} : { body: "{}" }),
              });
              if (status === 404) expect(text).toContain('"not-found"');
              else if (status !== 405)
                served.push(`${listener} ${method} ${path}`);
            }
        expect(sorted(served)).toEqual(
          sorted([...mounted.map(({ route }) => route), READY]),
        );

        // One admitted request to each listener shows what it calls.
        const { administer } = enrollment(listeners.host);
        writeFileSync(
          join(cwd, "scope.json"),
          JSON.stringify({
            capabilities: ["work.read", "health.read"],
            repositories: [],
          }),
        );
        await administer(["allow", VIEWER, "--scope", "scope.json"]);
        const issued = ["token", VIEWER, "--class", "human-mcp"];
        const { token } = await administer(issued);
        const bearer = ["Authorization", `Bearer ${token}`] as const;
        expect(await signIn.open(PRINCIPAL)).toMatchObject({ ok: true });
        const message = (kind: string, v: number, payload: object = {}) => ({
          kind,
          v,
          id: crypto.randomUUID(),
          payload,
        });
        const call = (name: string, args: object) => ({
          path: "/mcp",
          headers: [bearer, ["Content-Type", "application/json"]] as const,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        const challenge = Buffer.alloc(32, 1).toString("base64url");
        for (const [listener, status, request] of [
          ["webhooks", 202, { path: "/webhooks/github", ...pullDelivery() }],
          [
            "host",
            200,
            {
              path: "/v1/epoch",
              body: JSON.stringify(message("epoch.fetch", 1, { challenge })),
            },
          ],
          [
            "feed",
            200,
            call(
              "hub_snapshot",
              message("viewer.snapshot", 1, { views: ["health"] }),
            ),
          ],
          [
            "auth",
            200,
            {
              method: "GET",
              path: "/auth/me",
              headers: [
                ["Host", new URL(config.dashboardOrigin).host],
                ["Cookie", `__Host-jig_session=${signIn.token}`],
              ],
            },
          ],
        ] as const)
          expect({
            listener,
            ...(await send(listener, request)),
          }).toMatchObject({ listener, status });
        // A route with no handler shows here, and a handler with no route.
        const answered = handlersIn(lookups());
        expect(sorted([...answered, ...OWN, ...UNANSWERED])).toEqual(
          sorted(
            mounted.map(({ route, name }) => `${listenerOf(route)} ${name}`),
          ),
        );
        expect(answered.filter((name) => UNANSWERED.includes(name))).toEqual(
          [],
        );

        // A tool the Hub has is refused for a version it does not speak, and
        // any other as no request at all.
        for (const { status, tool, name } of rows) {
          if (tool === undefined) continue;
          const old = message(name, 99);
          const answer = await send("feed", call(tool, old));
          expect({ tool, status: answer.status }).toEqual({
            tool,
            status: status === "cutover" ? 426 : 400,
          });
        }
      }, start);
    });
  },
  60_000,
);

test("only the browser that comes back from Atlassian brings the feed a query", () => {
  const path = "/sources/jira/callback";
  expect(readsQuery("feed", path)).toBe(true);
  expect(readsQuery("feed", "/feed/snapshot")).toBe(false);
  expect(readsQuery("webhooks", path)).toBe(false);
});
