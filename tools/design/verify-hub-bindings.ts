// Scope: the installed check of the hosted hub contract's audience bindings
// (packages/README.md § Audience bindings). It builds each client and
// the hub into their own artifacts, installs each outside the checkout, and
// sends every route's messages, on each of its endpoints, from the program
// that writes them to the one that reads them: requests (body-less calls
// included) and their replies, the error envelope and every alternate reply,
// and the hub's deliveries; it fails when any of them was not exercised. It
// asks each installed client to write routes it must not reach (another
// audience, an incompatible version, a capability it lacks) and each reader
// to admit what it must not (the same, and an endpoint its binding does not
// serve), and expects a refusal. It inspects each client artifact for
// another audience's routes, and checks that another artifact holds each of
// those strings, so the scan is shown able to see them.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bindingPlan,
  type PlannedBinding,
  type PlannedRoute,
} from "../../packages/protocol/scripts/contract/bindings.ts";
import type {
  Peer,
  Step,
  Wire,
} from "../../packages/protocol/src/contract/binding-runtime.ts";
import {
  DOCUMENTS,
  registry,
} from "../../packages/protocol/src/contract/index.ts";
import { isRecord } from "../../lib/record.ts";
import { artifactProblems, installAndRun } from "../packages/artifact-check.ts";
import { artifactFiles, buildPackage } from "../packages/build-package.ts";
import {
  definitionSamples,
  reportResult,
  timed,
} from "./verify-hub-contract.ts";

const GENERATE_TIMEOUT_MS = 180_000;

/** Which installed program holds which bindings (each package's `src/main.ts`). */
export const PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  "packages/app": ["browser"],
  "packages/dispatcher": ["host", "worker"],
  "packages/integration": ["integration"],
  "packages/harness": ["cli", "mcp", "worker"],
  "packages/hub": ["admin", "browser", "cli", "host", "integration", "mcp"],
};
/** The arguments with which a program runs a file of steps, where the file alone does not say so. */
const STEPS_ARGS: Readonly<Record<string, readonly string[]>> = {
  "packages/harness": ["protocol-steps"],
};
const HUB = "packages/hub";
/** The program that calls the hub on each binding; the admin commands ship with the hub. */
const CLIENT: Readonly<Record<string, string>> = {
  admin: HUB,
  browser: "packages/app",
  host: "packages/dispatcher",
  integration: "packages/integration",
  cli: "packages/harness",
  mcp: "packages/harness",
};

/** Every viewer capability, so a positive case is never refused for one. */
const ALL: Peer = {
  versions: [1],
  capabilities: [
    "work.read",
    "health.read",
    "fleet.read",
    "work.operate",
    "fleet.admin",
    "work.merge",
    "teams.configure",
  ],
};

export interface BindingsReport {
  failures: string[];
  counts: {
    bindings: number;
    routes: number;
    requests: number;
    replies: number;
    deliveries: number;
    refusals: number;
  };
  timings: Record<string, number>;
}

/** Which program writes and which reads a route's request. */
function sides(binding: string, direction: string) {
  if (binding === "worker")
    return direction === "worker-to-dispatcher"
      ? { writer: "packages/harness", reader: "packages/dispatcher" }
      : { writer: "packages/dispatcher", reader: "packages/harness" };
  const client = CLIENT[binding] as string;
  return direction === "hub-to-client"
    ? { writer: HUB, reader: client }
    : { writer: client, reader: HUB };
}

type Outcome = {
  ok: boolean;
  code?: string;
  name?: string;
  wire?: Wire;
  body?: string;
};

/** Steps for each program, run in one installed run per program and stage. */
class Stage {
  readonly steps = new Map<string, Step[]>();
  readonly checks: {
    program: string;
    at: number;
    check: (o: Outcome) => void;
  }[] = [];

  add(program: string, step: Step, check: (o: Outcome) => void): void {
    const list = this.steps.get(program) ?? [];
    this.checks.push({ program, at: list.length, check });
    list.push(step);
    this.steps.set(program, list);
  }

  run(dists: Map<string, string>, root: string, failures: string[]): void {
    const results = new Map<string, Outcome[]>();
    for (const [program, steps] of this.steps) {
      const run = installAndRun(dists.get(program) as string, root, {
        args: STEPS_ARGS[program] ?? [],
        expected: artifactFiles(program),
        input: JSON.stringify(steps),
      });
      failures.push(...run.problems.map((p) => `${program}: ${p}`));
      const printed = printedResults(run.stdout);
      if (typeof printed === "string")
        failures.push(
          `${program}: the installed program printed no results: ${printed}`,
        );
      else results.set(program, printed);
    }
    for (const { program, at, check } of this.checks) {
      const printed = results.get(program);
      const outcome = printed?.[at];
      if (outcome !== undefined) check(outcome);
      else if (printed !== undefined)
        failures.push(`${program}: the installed program gave no result ${at}`);
    }
  }
}

const definition = (schemaRef: string): string =>
  schemaRef.split("#/$defs/")[1] ?? "";

/** The results an installed program printed, or why it printed none. */
function printedResults(stdout: string): Outcome[] | string {
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const results = isRecord(printed) ? printed.results : undefined;
  return Array.isArray(results) && results.every(isRecord)
    ? results.map((r) => ({ ...r, ok: r.ok === true }))
    : "the output has no list of results";
}

interface Context {
  plan: PlannedBinding[];
  samples: Map<string, unknown[]>;
  report: BindingsReport;
  /** What a successful read exercised: each request route, reply kind and delivery kind. */
  covered: Set<string>;
  first: Stage;
  second: Stage;
  third: Stage;
}

type PlannedEndpoint = PlannedRoute["endpoints"][number];

/** A route's endpoints, one per listener and path. */
const endpointsOf = (route: PlannedRoute): PlannedEndpoint[] =>
  route.endpoints.filter(
    (e, i, all) =>
      all.findIndex((x) => x.listener === e.listener && x.path === e.path) ===
      i,
  );

const sameEndpoint = (a: PlannedEndpoint, b: PlannedEndpoint): boolean =>
  a.method === b.method &&
  a.path === b.path &&
  a.listener === b.listener &&
  a.mcpTool === b.mcpTool;

/** The request a route's writer sends: a sample, nothing for a body-less call, or undefined when the route sends none. */
function requestSample(
  b: string,
  route: PlannedRoute,
  ctx: Context,
): { message: unknown } | undefined {
  const request = route.request;
  if (request === undefined)
    return route.bodiless ? { message: undefined } : undefined;
  const message = ctx.samples.get(definition(request.schemaRef))?.[0];
  if (message !== undefined) return { message };
  ctx.report.failures.push(
    `${b} ${route.name}: no valid ${definition(request.schemaRef)} sample`,
  );
  return undefined;
}

/** Every endpoint's request written by its writer and read by its reader, each reply sent back to the writer. */
function requestCases(b: string, route: PlannedRoute, ctx: Context): void {
  const { report } = ctx;
  const sample = requestSample(b, route, ctx);
  if (sample === undefined) return;
  for (const endpoint of endpointsOf(route)) {
    const { writer, reader } = sides(b, endpoint.direction);
    const at = `${b} ${route.name} at ${endpoint.path || endpoint.mcpTool} on ${endpoint.listener}`;
    const where = {
      listener: endpoint.listener,
      path: endpoint.path,
      direction: endpoint.direction,
    };
    const step: Step = {
      binding: b,
      op: "write-request",
      name: route.name,
      message: sample.message,
      peer: ALL,
      at: where,
    };
    ctx.first.add(writer, step, (written) => {
      if (!written.ok || written.wire === undefined)
        return void report.failures.push(
          `${at}: ${writer} did not write the request (${written.code})`,
        );
      ctx.second.add(
        reader,
        {
          binding: b,
          op: "read-request",
          wire: written.wire,
          peer: ALL,
          directions: [endpoint.direction],
        },
        (read) => {
          if (!read.ok || read.name !== route.name)
            return void report.failures.push(
              `${at}: ${reader} did not read the request (${read.code ?? read.name})`,
            );
          report.counts.requests++;
          ctx.covered.add(`${b} ${route.name} request`);
        },
      );
      replyCases(b, route, { writer, reader, at }, ctx);
    });
    readerRefusals(ctx, b, route, endpoint, sample.message);
    directionRefusals(ctx, b, route, endpoint, sample.message);
  }
}

/** The binding's other directions, in which the route is not served. */
const otherDirections = (
  plan: PlannedBinding[],
  b: string,
  route: PlannedRoute,
  endpoint: PlannedEndpoint,
): string[] =>
  (plan.find((p) => p.declaration.name === b)?.declaration.directions ?? [])
    .filter((d) => d !== endpoint.direction)
    .filter((d) => !route.endpoints.some((e) => e.direction === d));

/**
 * A request in a direction its side does not take: the writer refuses to
 * send it that way, and the reader refuses to read it from that direction.
 */
function directionRefusals(
  ctx: Context,
  b: string,
  route: PlannedRoute,
  endpoint: PlannedEndpoint,
  message: unknown,
): void {
  const other = otherDirections(ctx.plan, b, route, endpoint);
  if (other.length === 0) return;
  const { writer, reader } = sides(b, endpoint.direction);
  const what = `${b} ${route.name} ${endpoint.direction} as ${other.join(", ")}`;
  for (const direction of other)
    expectRefusal(
      ctx,
      writer,
      {
        binding: b,
        op: "write-request",
        name: route.name,
        message,
        peer: ALL,
        at: { direction },
      },
      "not-found",
      `writing ${what}`,
    );
  const body = message === undefined ? "" : JSON.stringify(message);
  expectRefusal(
    ctx,
    reader,
    {
      binding: b,
      op: "read-request",
      wire: { ...endpoint, body },
      peer: ALL,
      directions: other,
    },
    "not-found",
    `reading ${what}`,
  );
}

function replyCases(
  b: string,
  route: PlannedRoute,
  side: { writer: string; reader: string; at: string },
  ctx: Context,
): void {
  for (const reply of route.replies) {
    const message = ctx.samples.get(definition(reply.schemaRef))?.[0];
    if (message === undefined) {
      ctx.report.failures.push(
        `${side.at}: no valid ${definition(reply.schemaRef)} sample`,
      );
      continue;
    }
    ctx.second.add(
      side.reader,
      { binding: b, op: "write-reply", name: route.name, message },
      (written) => {
        if (!written.ok || written.body === undefined)
          return void ctx.report.failures.push(
            `${side.at}: ${side.reader} did not write ${reply.kind}`,
          );
        ctx.third.add(
          side.writer,
          {
            binding: b,
            op: "read-reply",
            name: route.name,
            body: written.body,
          },
          (read) => {
            if (!read.ok)
              return void ctx.report.failures.push(
                `${side.at}: ${side.writer} did not read ${reply.kind}`,
              );
            ctx.report.counts.replies++;
            ctx.covered.add(`${b} ${route.name} reply ${reply.kind}`);
          },
        );
      },
    );
  }
}

function deliveryCases(b: string, route: PlannedRoute, ctx: Context): void {
  const reader = b === "worker" ? undefined : CLIENT[b];
  for (const delivery of route.deliveries) {
    const message = ctx.samples.get(definition(delivery.schemaRef))?.[0];
    if (reader === undefined || message === undefined) {
      ctx.report.failures.push(
        `${b} ${route.name}: no valid ${delivery.kind} sample or no reader`,
      );
      continue;
    }
    ctx.first.add(
      HUB,
      { binding: b, op: "write-delivery", name: route.name, message },
      (written) => {
        if (!written.ok || written.body === undefined)
          return void ctx.report.failures.push(
            `${b} ${route.name}: the hub did not write ${delivery.kind}`,
          );
        ctx.second.add(
          reader,
          {
            binding: b,
            op: "read-delivery",
            name: route.name,
            body: written.body,
          },
          (read) => {
            if (!read.ok)
              return void ctx.report.failures.push(
                `${b} ${route.name}: ${reader} did not read ${delivery.kind}`,
              );
            ctx.report.counts.deliveries++;
            ctx.covered.add(`${b} ${route.name} delivery ${delivery.kind}`);
          },
        );
      },
    );
  }
}

/** Everything a successful read must have exercised. */
function expectedCoverage(plan: PlannedBinding[]): string[] {
  return plan.flatMap(({ declaration: { name: b }, routes }) =>
    routes.flatMap((r) => [
      ...(r.request !== undefined || r.bodiless
        ? [`${b} ${r.name} request`]
        : []),
      ...r.replies.map((m) => `${b} ${r.name} reply ${m.kind}`),
      ...r.deliveries.map((m) => `${b} ${r.name} delivery ${m.kind}`),
    ]),
  );
}

/** Expects the step to be refused with `code`, and counts it. */
function expectRefusal(
  ctx: Context,
  program: string,
  step: Step,
  code: string,
  what: string,
): void {
  ctx.first.add(program, step, (o) => {
    if (!o.ok && o.code === code) ctx.report.counts.refusals++;
    else
      ctx.report.failures.push(
        `${program} ${what}: expected ${code}, got ${o.ok ? "ok" : o.code}`,
      );
  });
}

/** Another binding the reader holds that serves nothing at this endpoint. */
const otherBinding = (
  plan: PlannedBinding[],
  reader: string,
  b: string,
  endpoint: PlannedEndpoint,
): string | undefined =>
  plan.find(
    (p) =>
      p.declaration.name !== b &&
      (PROGRAMS[reader] ?? []).includes(p.declaration.name) &&
      !p.routes.some((r) => r.endpoints.some((e) => sameEndpoint(e, endpoint))),
  )?.declaration.name;

/** The reader refuses a request at a version it does not accept, without a capability, or through a binding that does not serve the endpoint. */
function readerRefusals(
  ctx: Context,
  b: string,
  route: PlannedRoute,
  endpoint: PlannedEndpoint,
  message: unknown,
): void {
  const { reader } = sides(b, endpoint.direction);
  const body = message === undefined ? "" : JSON.stringify(message);
  const wire: Wire = { ...endpoint, body };
  const read = (w: Wire, peer: Peer, through = b): Step => ({
    binding: through,
    op: "read-request",
    wire: w,
    peer,
  });
  const what = `reading ${b} ${route.name} on ${endpoint.listener}`;
  const refused = (step: Step, code: string, why: string) =>
    expectRefusal(ctx, reader, step, code, `${what} ${why}`);
  refused(
    read(wire, { ...ALL, versions: [2] }),
    "version-incompatible",
    "from a version 2 peer",
  );
  if (isRecord(message))
    refused(
      read({ ...wire, body: JSON.stringify({ ...message, v: 2 }) }, ALL),
      "version-incompatible",
      "at version 2",
    );
  if (route.capabilities !== undefined)
    refused(
      read(wire, { versions: [1] }),
      "outside-scope",
      "without a capability",
    );
  const other = otherBinding(ctx.plan, reader, b, endpoint);
  if (other !== undefined)
    refused(read(wire, ALL, other), "not-found", `through ${other}`);
}

/** Whether none of the program's bindings holds a route of this name. */
const foreignTo = (
  plan: PlannedBinding[],
  held: readonly string[],
  name: string,
): boolean =>
  !plan.some(
    (p) =>
      held.includes(p.declaration.name) &&
      p.routes.some((r) => r.name === name),
  );

/** A route of a binding the program does not hold: refused through its own binding and through the foreign one. */
function wrongAudience(
  ctx: Context,
  program: string,
  binding: string,
  route: PlannedRoute,
  message: unknown,
): void {
  const held = PROGRAMS[program] ?? [];
  for (const through of [held[0] as string, binding])
    expectRefusal(
      ctx,
      program,
      {
        binding: through,
        op: "write-request",
        name: route.name,
        message,
        peer: ALL,
      },
      "not-found",
      `${binding} ${route.name} through ${through}`,
    );
}

/** A route the program holds, at a version the peer does not accept and without a capability it needs. */
function ownRefusals(
  ctx: Context,
  program: string,
  binding: string,
  route: PlannedRoute,
  message: unknown,
): void {
  const step = {
    binding,
    op: "write-request" as const,
    name: route.name,
    message,
  };
  const what = `${binding} ${route.name}`;
  expectRefusal(
    ctx,
    program,
    { ...step, peer: { ...ALL, versions: [2] } },
    "version-incompatible",
    what,
  );
  if (route.capabilities !== undefined)
    expectRefusal(
      ctx,
      program,
      { ...step, peer: { versions: [1] } },
      "outside-scope",
      what,
    );
}

/** One route's refusals for one installed client. */
function routeRefusals(
  ctx: Context,
  program: string,
  binding: string,
  route: PlannedRoute,
): void {
  if (route.request === undefined && !route.bodiless) return;
  const held = PROGRAMS[program] ?? [];
  const message = route.request
    ? ctx.samples.get(definition(route.request.schemaRef))?.[0]
    : undefined;
  if (held.includes(binding))
    ownRefusals(ctx, program, binding, route, message);
  else if (foreignTo(ctx.plan, held, route.name))
    wrongAudience(ctx, program, binding, route, message);
}

/** Each installed client asked for what it must not do. */
function refusalCases(ctx: Context): void {
  for (const program of Object.keys(PROGRAMS).filter((p) => p !== HUB))
    for (const { declaration, routes } of ctx.plan)
      for (const route of routes)
        routeRefusals(ctx, program, declaration.name, route);
}

const messagesOf = (r: PlannedRoute) =>
  [r.request, ...r.replies, ...r.deliveries].flatMap((m) => (m ? [m] : []));

/** Route paths and request kinds of the bindings a program does not hold, which its artifact must not contain. */
export function foreignStrings(
  plan: PlannedBinding[],
  held: readonly string[],
): string[] {
  const own = plan.filter((b) => held.includes(b.declaration.name));
  const others = plan.filter((b) => !held.includes(b.declaration.name));
  const ownRoutes = own.flatMap((b) => b.routes);
  const ownPaths = new Set(
    ownRoutes.flatMap((r) => r.endpoints.map((e) => e.path)),
  );
  const ownKinds = new Set(
    ownRoutes.flatMap((r) => [r.name, ...messagesOf(r).map((m) => m.kind)]),
  );
  const routes = others.flatMap((b) => b.routes);
  const paths = routes
    .flatMap((r) => r.endpoints.map((e) => e.path))
    .filter((path) => path !== "" && !ownPaths.has(path));
  const kinds = routes
    .flatMap((r) => [r.name, ...messagesOf(r).map((m) => m.kind)])
    .filter((kind) => !ownKinds.has(kind));
  return [...new Set([...paths, ...kinds].map((v) => JSON.stringify(v)))].sort(
    (a, b) => a.localeCompare(b, "en"),
  );
}

/**
 * A client artifact's foreign strings: none may be in it, and each must be in
 * another artifact, which shows the scan would see it if it leaked.
 */
function foreignProblems(
  plan: PlannedBinding[],
  program: string,
  texts: Map<string, string>,
): string[] {
  const foreign = foreignStrings(plan, PROGRAMS[program] ?? []);
  const text = texts.get(program) ?? "";
  const others = [...texts].filter(([p]) => p !== program).map(([, t]) => t);
  const found = foreign.filter((s) => text.includes(s));
  const unseen = foreign.filter((s) => !others.some((t) => t.includes(s)));
  return [
    ...(found.length > 0
      ? [
          `${program}: the artifact holds another audience's routes: ${found.join(", ")}`,
        ]
      : []),
    ...(unseen.length > 0
      ? [
          `${program}: no other artifact holds ${unseen.join(", ")}, so the scan cannot see them`,
        ]
      : []),
  ];
}

function inspect(
  plan: PlannedBinding[],
  dists: Map<string, string>,
  root: string,
  failures: string[],
): void {
  const texts = new Map(
    [...dists].map(([p, d]) => [
      p,
      artifactFiles(p)
        .map((file) => readFileSync(join(d, file), "utf8"))
        .join("\n"),
    ]),
  );
  for (const [program, dist] of dists) {
    failures.push(
      ...artifactProblems(dist, {
        expected: artifactFiles(program),
        forbiddenPaths: [root],
        ...(program === HUB ? { expectedPackage: "@jig/hub" } : {}),
      }).map((p) => `${program}: ${p}`),
    );
    if (program !== HUB)
      failures.push(...foreignProblems(plan, program, texts));
  }
}

/** Builds, installs and exercises every binding from the tree at `root`. */
export async function verifyHubBindings(root: string): Promise<BindingsReport> {
  const report: BindingsReport = {
    failures: [],
    counts: {
      bindings: 0,
      routes: 0,
      requests: 0,
      replies: 0,
      deliveries: 0,
      refusals: 0,
    },
    timings: {},
  };
  const { failures, timings } = report;
  const { bindings: plan, problems } = bindingPlan(DOCUMENTS, registry);
  failures.push(...problems);
  report.counts.bindings = plan.length;
  report.counts.routes = plan.reduce((n, b) => n + b.routes.length, 0);
  const generated = await timed(timings, "generate", () =>
    Bun.spawnSync([process.execPath, "--no-env-file", "scripts/generate.ts"], {
      cwd: join(root, "packages/protocol"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: GENERATE_TIMEOUT_MS,
    }),
  );
  if (generated.exitCode !== 0)
    failures.push(
      `the generator failed: ${generated.stderr.toString().trim()}`,
    );
  if (failures.length > 0) return report;
  const names = [
    ...new Set(
      plan.flatMap((b) =>
        b.routes.flatMap((r) =>
          [r.request, ...r.replies, ...r.deliveries].flatMap((m) =>
            m ? [definition(m.schemaRef)] : [],
          ),
        ),
      ),
    ),
  ];
  const samples = await timed(timings, "samples", () =>
    definitionSamples(root, names, failures),
  );
  const base = mkdtempSync(join(tmpdir(), "jig-bindings-"));
  try {
    const dists = new Map<string, string>();
    await timed(timings, "build", async () => {
      for (const program of Object.keys(PROGRAMS)) {
        const out = join(base, program);
        await buildPackage(root, program, out);
        dists.set(program, out);
      }
    });
    await timed(timings, "inspect", () => inspect(plan, dists, root, failures));
    const ctx: Context = {
      plan,
      samples,
      covered: new Set(),
      report,
      first: new Stage(),
      second: new Stage(),
      third: new Stage(),
    };
    for (const { declaration, routes } of plan)
      for (const route of routes) {
        requestCases(declaration.name, route, ctx);
        deliveryCases(declaration.name, route, ctx);
      }
    refusalCases(ctx);
    await timed(timings, "write", () => ctx.first.run(dists, root, failures));
    await timed(timings, "read and answer", () =>
      ctx.second.run(dists, root, failures),
    );
    await timed(timings, "read answers", () =>
      ctx.third.run(dists, root, failures),
    );
    const missed = expectedCoverage(plan).filter((c) => !ctx.covered.has(c));
    if (missed.length > 0)
      failures.push(`never exercised end to end: ${missed.join("; ")}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return report;
}

async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..", "..");
  const start = performance.now();
  const report = await verifyHubBindings(root);
  return reportResult("hub bindings", report, start, (phases, total) => {
    const c = report.counts;
    return `hub bindings: OK — ${c.bindings} bindings, ${c.routes} routes; installed programs wrote and read ${c.requests} requests, ${c.replies} replies and ${c.deliveries} deliveries, and refused ${c.refusals} calls they must not make or admit (${phases}; total ${total} ms)`;
  });
}

if (import.meta.main) process.exitCode = await main();
