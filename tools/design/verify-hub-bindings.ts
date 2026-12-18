// Scope: the installed check of the hosted hub contract's audience bindings
// (packages/README.md § Audience bindings). It builds each stand-in client and
// the hub into their own artifacts, installs each outside the checkout, and
// sends every route's messages from the program that writes them to the one
// that reads them: requests and their replies, the error envelope and every
// alternate reply, and the hub's deliveries. It also asks each installed
// client to write routes it must not reach (another audience, an
// incompatible version, a capability it lacks) and expects a refusal, and
// inspects each client artifact for another audience's routes.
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
import { buildPackage } from "../packages/build-package.ts";
import { definitionSamples } from "./verify-hub-contract.ts";

const GENERATE_TIMEOUT_MS = 180_000;

/** Which installed program holds which bindings (each stand-in's `src/main.ts`). */
export const PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  "packages/app": ["browser"],
  "packages/dispatcher": ["host", "worker"],
  "packages/integration": ["integration"],
  "packages/harness": ["cli", "mcp", "worker"],
  "packages/hub": ["browser", "cli", "host", "integration", "mcp"],
};
const HUB = "packages/hub";
const CLIENT: Readonly<Record<string, string>> = {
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
      const outcome = results.get(program)?.[at];
      if (outcome !== undefined) check(outcome);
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
  samples: Map<string, unknown[]>;
  report: BindingsReport;
  first: Stage;
  second: Stage;
  third: Stage;
}

/** One request per listener, read by its reader, each reply sent back to the writer. */
function requestCases(b: string, route: PlannedRoute, ctx: Context): void {
  const { report, samples } = ctx;
  const request = route.request;
  if (request === undefined) return;
  const message = samples.get(definition(request.schemaRef))?.[0];
  if (message === undefined) {
    report.failures.push(
      `${b} ${route.name}: no valid ${definition(request.schemaRef)} sample`,
    );
    return;
  }
  for (const endpoint of route.endpoints.filter(
    (e, i, all) => all.findIndex((x) => x.listener === e.listener) === i,
  )) {
    const { writer, reader } = sides(b, endpoint.direction);
    const at = `${b} ${route.name} on ${endpoint.listener}`;
    ctx.first.add(
      writer,
      {
        binding: b,
        op: "write-request",
        name: route.name,
        message,
        peer: ALL,
        listener: endpoint.listener,
      },
      (written) => {
        if (!written.ok || written.wire === undefined)
          return void report.failures.push(
            `${at}: ${writer} did not write the request (${written.code})`,
          );
        report.counts.requests++;
        ctx.second.add(
          reader,
          { binding: b, op: "read-request", wire: written.wire, peer: ALL },
          (read) => {
            if (!read.ok || read.name !== route.name)
              report.failures.push(
                `${at}: ${reader} did not read the request (${read.code ?? read.name})`,
              );
          },
        );
        replyCases(b, route, { writer, reader, at }, ctx);
      },
    );
  }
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
            if (read.ok) ctx.report.counts.replies++;
            else
              ctx.report.failures.push(
                `${side.at}: ${side.writer} did not read ${reply.kind}`,
              );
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
            if (read.ok) ctx.report.counts.deliveries++;
            else
              ctx.report.failures.push(
                `${b} ${route.name}: ${reader} did not read ${delivery.kind}`,
              );
          },
        );
      },
    );
  }
}

/** Each installed client asked for what it must not do, and the hub asked to read a request on the wrong binding. */
function refusalCases(plan: PlannedBinding[], ctx: Context): void {
  const expectRefusal = (
    program: string,
    step: Step,
    code: string,
    what: string,
  ) =>
    ctx.first.add(program, step, (o) => {
      if (!o.ok && o.code === code) ctx.report.counts.refusals++;
      else
        ctx.report.failures.push(
          `${program} ${what}: expected ${code}, got ${o.ok ? "ok" : o.code}`,
        );
    });
  for (const [program, held] of Object.entries(PROGRAMS)) {
    if (program === HUB) continue;
    for (const { declaration, routes } of plan) {
      const own = held.includes(declaration.name);
      for (const route of routes) {
        if (route.request === undefined) continue;
        const message = ctx.samples.get(
          definition(route.request.schemaRef),
        )?.[0];
        const foreign = held.every(
          (h) =>
            !plan
              .find((p) => p.declaration.name === h)
              ?.routes.some((r) => r.name === route.name),
        );
        if (!own && foreign)
          for (const binding of [held[0] as string, declaration.name])
            expectRefusal(
              program,
              {
                binding,
                op: "write-request",
                name: route.name,
                message,
                peer: ALL,
              },
              "not-found",
              `${binding} ${route.name}`,
            );
        if (!own) continue;
        const name = declaration.name;
        expectRefusal(
          program,
          {
            binding: name,
            op: "write-request",
            name: route.name,
            message,
            peer: { ...ALL, versions: [2] },
          },
          "version-incompatible",
          `${name} ${route.name} at version 2`,
        );
        if (route.capability !== undefined)
          expectRefusal(
            program,
            {
              binding: name,
              op: "write-request",
              name: route.name,
              message,
              peer: { versions: [1] },
            },
            "outside-scope",
            `${name} ${route.name} without ${route.capability}`,
          );
      }
    }
  }
}

/** Route paths and request kinds of the bindings a program does not hold, which its artifact must not contain. */
export function foreignStrings(
  plan: PlannedBinding[],
  held: readonly string[],
): string[] {
  const own = plan.filter((b) => held.includes(b.declaration.name));
  const ownPaths = new Set(
    own.flatMap((b) => b.routes.flatMap((r) => r.endpoints.map((e) => e.path))),
  );
  const ownKinds = new Set(
    own.flatMap((b) =>
      b.routes.flatMap((r) => [
        r.name,
        ...[r.request, ...r.replies, ...r.deliveries].flatMap((m) =>
          m ? [m.kind] : [],
        ),
      ]),
    ),
  );
  const out = new Set<string>();
  for (const b of plan) {
    if (held.includes(b.declaration.name)) continue;
    for (const r of b.routes) {
      for (const e of r.endpoints)
        if (e.path !== "" && !ownPaths.has(e.path))
          out.add(JSON.stringify(e.path));
      if (r.request !== undefined && !ownKinds.has(r.request.kind))
        out.add(JSON.stringify(r.request.kind));
    }
  }
  return [...out].sort();
}

function inspect(
  plan: PlannedBinding[],
  dists: Map<string, string>,
  root: string,
  failures: string[],
): void {
  for (const [program, held] of Object.entries(PROGRAMS)) {
    const dist = dists.get(program) as string;
    failures.push(
      ...artifactProblems(dist, { forbiddenPaths: [root] }).map(
        (p) => `${program}: ${p}`,
      ),
    );
    if (program === HUB) continue;
    const text = readFileSync(join(dist, "main.js"), "utf8");
    const found = foreignStrings(plan, held).filter((s) => text.includes(s));
    if (found.length > 0)
      failures.push(
        `${program}: the artifact holds another audience's routes: ${found.join(", ")}`,
      );
  }
}

const timed = async <T>(
  timings: Record<string, number>,
  phase: string,
  run: () => T | Promise<T>,
): Promise<T> => {
  const start = performance.now();
  try {
    return await run();
  } finally {
    timings[phase] = Math.round(performance.now() - start);
  }
};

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
      samples,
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
    refusalCases(plan, ctx);
    await timed(timings, "write", () => ctx.first.run(dists, root, failures));
    await timed(timings, "read and answer", () =>
      ctx.second.run(dists, root, failures),
    );
    await timed(timings, "read answers", () =>
      ctx.third.run(dists, root, failures),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return report;
}

async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..", "..");
  const start = performance.now();
  const report = await verifyHubBindings(root);
  const total = Math.round(performance.now() - start);
  const phases = Object.entries(report.timings)
    .map(([p, ms]) => `${p} ${ms} ms`)
    .join(", ");
  if (report.failures.length > 0) {
    console.error(`hub bindings: ${report.failures.length} failure(s)`);
    for (const failure of report.failures) console.error(`  - ${failure}`);
    console.error(`(${phases}; total ${total} ms)`);
    return 1;
  }
  const c = report.counts;
  console.log(
    `hub bindings: OK — ${c.bindings} bindings, ${c.routes} routes; installed programs wrote and read ${c.requests} requests, ${c.replies} replies and ${c.deliveries} deliveries, and refused ${c.refusals} calls outside their audience (${phases}; total ${total} ms)`,
  );
  return 0;
}

if (import.meta.main) process.exitCode = await main();
