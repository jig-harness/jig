/**
 * How the test-only skeleton reads a request and writes its reply or a
 * delivery. Two codecs share one shape:
 *
 * - the generated audience bindings (`packages/protocol/generated/contract/
 *   bindings/*`), which check every message against its schema and refuse
 *   with the binding runtime's own codes; the generated files are git-ignored,
 *   so they are loaded dynamically after the generator has run;
 * - a registry-derived codec for the independent contract cases. The cases
 *   check each reply against its schema themselves and must see a faulty
 *   reply as the subject wrote it, and routing them through the generated
 *   bindings would put the generator in that fast check, so this codec checks
 *   only that a route exists and that a reply is of a kind it declares.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type AudienceBinding,
  type Peer,
  readRequest,
  type RouteBinding,
  type Wire,
  writeDelivery,
  writeReply,
} from "../../../packages/protocol/src/contract/binding-runtime.ts";
import { isRecord } from "../../../lib/record.ts";
import {
  type Endpoint,
  hubEndpoints,
  locator,
  methodAndPath,
  type Signature,
  wireLocator,
} from "./signatures.ts";

/** Why a message was not read or written; the same shape as the binding runtime's refusal. */
export interface Refused {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
}

export type Sent = { readonly ok: true; readonly body: string } | Refused;

/** A request the listener read. */
export interface Reading {
  readonly ok: true;
  /** The route's name: the request kind, or the call's name when it sends no body. */
  readonly name: string;
  readonly message: unknown;
  /** A raw delivery of bytes the contract has no message for (a webhook). */
  readonly raw: boolean;
  /** Writes the reply to this request, or refuses a message that is none of its replies. */
  reply(message: unknown): Sent;
}

export interface Codec {
  read(wire: Wire, peer: Peer): Reading | Refused;
  /** Writes a message the Hub delivers on a signature's endpoint. */
  delivery(signature: Signature, endpoint: Endpoint, message: unknown): Sent;
  /** Whether a message is a well-formed error envelope. */
  errorOk(message: unknown): boolean;
}

export const REQUEST_DIRECTIONS = ["client-to-hub", "source-to-hub"];

/** The skeleton failed to build a message the contract accepts, or was handed parts it cannot use. */
export class SkeletonDefect extends Error {
  override name = "SkeletonDefect";
}

const refused = (code: string, reason: string): Refused => ({
  ok: false,
  code,
  reason,
});

const raw = (wire: Wire): Reading => ({
  ok: true,
  name: "",
  message: wire.body,
  raw: true,
  reply: (message) =>
    message === undefined
      ? { ok: true, body: "" }
      : refused("invalid-reply", "a webhook is answered without a body"),
});

/** The generated bindings that serve each listener, in the order they are asked. */
export const SERVING: Readonly<Record<string, readonly string[]>> = {
  webhooks: [],
  host: ["host", "integration"],
  feed: ["browser", "mcp"],
  auth: ["browser"],
};

export type Bindings = Readonly<Record<string, AudienceBinding>>;

const sameEndpoint = (
  r: RouteBinding["endpoints"][number],
  e: Endpoint,
): boolean => {
  const { method, path } = methodAndPath(e.route);
  return (
    r.listener === e.listener &&
    r.direction === e.direction &&
    r.method === method &&
    r.path === path &&
    r.mcpTool === e.mcpTool
  );
};

/** The binding and route that serve a signature's endpoint. */
export function routeOf(
  bindings: Bindings,
  signature: Signature,
  endpoint: Endpoint,
): { binding: AudienceBinding; route: RouteBinding } | undefined {
  for (const name of SERVING[endpoint.listener] ?? []) {
    const binding = bindings[name];
    const route = Object.values(binding?.routes ?? {}).find(
      (r) =>
        r.opIds.includes(signature.opId) &&
        r.endpoints.some((e) => sameEndpoint(e, endpoint)),
    );
    if (binding && route) return { binding, route };
  }
  return undefined;
}

/** The first refusal that is not "not served here", else the first, else not-found. */
function bestRefusal(refusals: readonly Refused[], wire: Wire): Refused {
  return (
    refusals.find((r) => r.code !== "not-found") ??
    refusals[0] ??
    refused(
      "not-found",
      `nothing serves ${wire.method} ${wire.path} on ${wire.listener}`,
    )
  );
}

class BindingCodec implements Codec {
  private readonly bindings: Bindings;
  private readonly error: (value: unknown) => boolean;

  constructor(bindings: Bindings) {
    this.bindings = bindings;
    const frame = Object.values(bindings)
      .flatMap((b) => Object.values(b.routes))
      .flatMap((r) => r.replies)
      .find((m) => m.kind === "error");
    if (!frame)
      throw new SkeletonDefect("no generated binding declares an error reply");
    this.error = frame.check;
  }

  read(wire: Wire, peer: Peer): Reading | Refused {
    if (wire.listener === "webhooks") return raw(wire);
    const refusals: Refused[] = [];
    for (const name of SERVING[wire.listener] ?? []) {
      const binding = this.bindings[name];
      if (!binding) continue;
      const read = readRequest(binding, wire, peer, REQUEST_DIRECTIONS);
      if (!read.ok) {
        refusals.push(read);
        continue;
      }
      return {
        ok: true,
        name: read.name,
        message: read.message,
        raw: false,
        reply: (message) => writeReply(binding, read.name, message),
      };
    }
    return bestRefusal(refusals, wire);
  }

  delivery(signature: Signature, endpoint: Endpoint, message: unknown): Sent {
    const found = routeOf(this.bindings, signature, endpoint);
    if (!found)
      return refused(
        "not-found",
        `no binding route delivers ${signature.label}`,
      );
    return writeDelivery(found.binding, found.route.name, message);
  }

  errorOk(message: unknown): boolean {
    return this.error(message);
  }
}

/** A codec over the generated audience bindings. */
export const bindingCodec = (bindings: Bindings): Codec =>
  new BindingCodec(bindings);

class RegistryCodec implements Codec {
  private readonly served = new Map<string, Signature[]>();

  constructor(signatures: readonly Signature[]) {
    for (const s of signatures)
      for (const e of hubEndpoints(s).filter((x) =>
        REQUEST_DIRECTIONS.includes(x.direction),
      ))
        this.served.set(locator(e), [
          ...(this.served.get(locator(e)) ?? []),
          s,
        ]);
  }

  read(wire: Wire): Reading | Refused {
    if (wire.listener === "webhooks") return raw(wire);
    const candidates = this.served.get(wireLocator(wire)) ?? [];
    if (candidates.length === 0)
      return refused(
        "not-found",
        `nothing serves ${wire.method} ${wire.path} on ${wire.listener}`,
      );
    let message: unknown;
    if (wire.body !== "")
      try {
        message = JSON.parse(wire.body);
      } catch (error) {
        return refused(
          "invalid-request",
          `the request is not JSON: ${String(error)}`,
        );
      }
    const kind = isRecord(message) ? message.kind : undefined;
    const signature =
      candidates.find((s) => s.routeName === kind) ??
      (message === undefined ? candidates[0] : undefined);
    if (!signature)
      return refused(
        "not-found",
        `${wire.listener} serves no ${String(kind)} at ${wire.method} ${wire.path}`,
      );
    const allowed = new Set([...signature.replyKinds, "error"]);
    return {
      ok: true,
      name: signature.routeName,
      message,
      raw: false,
      reply: (reply) =>
        isRecord(reply) && allowed.has(String(reply.kind))
          ? { ok: true, body: JSON.stringify(reply) }
          : refused(
              "invalid-reply",
              `${signature.routeName}: ${isRecord(reply) ? String(reply.kind) : "the message"} is none of its replies`,
            ),
    };
  }

  delivery(signature: Signature): Sent {
    return refused(
      "not-found",
      `${signature.label}: the registry codec writes no deliveries`,
    );
  }

  errorOk(message: unknown): boolean {
    return isRecord(message) && message.kind === "error";
  }
}

/** A codec that routes by the registry and checks only that a reply's kind is declared. */
export const registryCodec = (signatures: readonly Signature[]): Codec =>
  new RegistryCodec(signatures);

const BINDING_NAMES = ["browser", "mcp", "host", "integration"] as const;
const BINDING_DIR = "packages/protocol/generated/contract/bindings";
const SOURCES = ["packages/protocol/src", "packages/protocol/scripts"];
const GENERATE_TIMEOUT_MS = 180_000;

function newestMtime(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((newest, entry) => {
    const path = join(dir, entry.name);
    return Math.max(
      newest,
      entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs,
    );
  }, 0);
}

/** Whether the generated bindings exist and are newer than every generator input. */
function generatedIsFresh(root: string): boolean {
  const outputs = join(root, "packages/protocol/generated/outputs.json");
  const present = BINDING_NAMES.every((n) =>
    existsSync(join(root, BINDING_DIR, `${n}.ts`)),
  );
  return (
    present &&
    existsSync(outputs) &&
    statSync(outputs).mtimeMs >=
      Math.max(...SOURCES.map((s) => newestMtime(join(root, s))))
  );
}

/** The outcome of each root's generator run in this process: the failure text, or null. */
const generated = new Map<string, string | null>();

/** Runs the protocol generator once per process unless its output is fresh; the failure text, if it failed. */
export function ensureGenerated(root: string): string | undefined {
  const known = generated.get(root);
  if (known !== undefined) return known ?? undefined;
  const failure = generatedIsFresh(root) ? undefined : runGenerator(root);
  generated.set(root, failure ?? null);
  return failure;
}

function runGenerator(root: string): string | undefined {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "scripts/generate.ts"],
    {
      cwd: join(root, "packages/protocol"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: GENERATE_TIMEOUT_MS,
    },
  );
  if (result.exitCode === 0) return undefined;
  const ended = result.exitedDueToTimeout
    ? `timed out after ${GENERATE_TIMEOUT_MS} ms`
    : `ended with ${result.signalCode ?? `exit ${result.exitCode}`}`;
  const said =
    result.stderr.toString().trim() || result.stdout.toString().trim();
  return `the generator ${ended}: ${said}`;
}

/** The generated audience bindings the skeleton's listeners read with. Throws when a file does not export its binding. */
export async function loadBindings(root: string): Promise<Bindings> {
  const entries = await Promise.all(
    BINDING_NAMES.map(async (name) => {
      const module: unknown = await import(
        join(root, BINDING_DIR, `${name}.ts`)
      );
      const binding = isRecord(module) ? module[name] : undefined;
      if (!isRecord(binding))
        throw new SkeletonDefect(
          `${BINDING_DIR}/${name}.ts does not export ${name}`,
        );
      return [name, binding as unknown as AudienceBinding] as const;
    }),
  );
  return Object.fromEntries(entries);
}
