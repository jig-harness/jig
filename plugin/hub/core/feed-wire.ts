/**
 * Portable wire helpers for the hub's `/feed` endpoint: base64url cursor
 * encoding/decoding, per-grant health filtering, request parsing and JSON
 * response wrappers.
 */
import { dropped } from "../../shared/dropped.ts";
import { attempt } from "../../shared/outcome.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import { type HealthReport, overallHealthClass } from "./health.ts";
import { hostJson } from "./host-enrollment.ts";
import { asObject } from "./host-wire.ts";
import { codedResponse } from "./routes.ts";
import type { HubRequest, HubResponse } from "./serving.ts";

export interface WorldCursorHead {
  readonly log: string;
  readonly seq: number;
}

export interface FeedCursorData {
  readonly v: 1;
  readonly foldVersion: number;
  readonly hosts: Readonly<
    Record<string, { readonly incarnation: string; readonly revision: number }>
  >;
  /** Change-log head positions per visible world partition (`repo:<slug>`, `directory`), when included. */
  readonly world?: Readonly<Record<string, WorldCursorHead>>;
}

/** Portable base64url encoder (no `Buffer`). */
function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replaceAll("=", "");
}

/** Portable base64url decoder (no `Buffer`). */
function decodeBase64Url(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return null;
  const padded =
    encoded.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (encoded.length % 4)) % 4);
  const decoded = attempt("invalid-cursor", "cursor is not base64url", () => {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  });
  return decoded.ok ? decoded.value : null;
}

export function encodeFeedCursor(data: FeedCursorData): string {
  return encodeBase64Url(JSON.stringify(data));
}

function decodeHostHeads(
  raw: unknown,
): Record<string, { incarnation: string; revision: number }> | null {
  const hostsObj = asObject(raw);
  if (hostsObj === null) return null;
  const hosts: Record<string, { incarnation: string; revision: number }> = {};
  for (const [host, entry] of Object.entries(hostsObj)) {
    const e = asObject(entry);
    if (
      e === null ||
      typeof e.incarnation !== "string" ||
      typeof e.revision !== "number" ||
      !Number.isSafeInteger(e.revision) ||
      e.revision < 0
    )
      return null;
    hosts[host] = { incarnation: e.incarnation, revision: e.revision };
  }
  return hosts;
}

function decodeWorldHeads(
  raw: unknown,
): Record<string, WorldCursorHead> | null {
  const worldObj = asObject(raw);
  if (worldObj === null) return null;
  const world: Record<string, WorldCursorHead> = {};
  for (const [partition, entry] of Object.entries(worldObj)) {
    const e = asObject(entry);
    if (
      e === null ||
      typeof e.log !== "string" ||
      typeof e.seq !== "number" ||
      !Number.isSafeInteger(e.seq) ||
      e.seq < 0
    )
      return null;
    world[partition] = { log: e.log, seq: e.seq };
  }
  return world;
}

export function decodeFeedCursor(raw: string): FeedCursorData | null {
  const text = decodeBase64Url(raw);
  if (text === null) return null;
  const parsed = attempt("invalid-cursor", "cursor is not JSON", (): unknown =>
    JSON.parse(text),
  );
  if (!parsed.ok) return null;
  const obj = asObject(parsed.value);
  if (
    obj === null ||
    obj.v !== 1 ||
    typeof obj.foldVersion !== "number" ||
    !Number.isSafeInteger(obj.foldVersion)
  )
    return null;
  const hosts = decodeHostHeads(obj.hosts);
  if (hosts === null) return null;
  const world =
    obj.world === undefined ? undefined : decodeWorldHeads(obj.world);
  if (obj.world !== undefined && world === null) return null;
  return {
    v: 1,
    foldVersion: obj.foldVersion,
    hosts,
    ...(world === undefined || world === null ? {} : { world }),
  };
}

export function okFeed(value: unknown): HubResponse {
  return hostJson({ ok: true, value });
}

export function failFeed(
  status: number,
  code: string,
  reason: string,
): HubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: false, failure: { code, reason } }),
  };
}

const SPEND_PREFIX = "spend-against-host:";

/**
 * The hub's health as `grant` may read it. A grant of `all` reads it whole. A
 * grant that lists repositories reads how fresh the hosts it sees are and what
 * its own repositories spend: the hub's jobs, sinks, other thresholds and
 * counts of waiting readers cover every repository, so they are left out
 * rather than sent as if they were the viewer's.
 */
export function filterHealthForGrant(
  health: HealthReport,
  visibleHosts: ReadonlySet<string>,
  grant: ViewerGrant,
): HealthReport {
  const fleetOwner = grant.repositories === "all";
  if (fleetOwner) return health;
  const feeds = health.feeds.filter((feed) => {
    if (feed.feed.startsWith("host:")) {
      const hostId = feed.feed.slice("host:".length);
      return visibleHosts.has(hostId);
    }
    return false;
  });
  const thresholds = health.thresholds.filter((row) => {
    if (row.signal.startsWith(SPEND_PREFIX)) {
      const repo = row.signal.slice(SPEND_PREFIX.length);
      return grantAllows(grant, repo);
    }
    return false;
  });
  const jobs = [] as HealthReport["jobs"];
  const sinks = [] as HealthReport["sinks"];
  const changes = {
    held: {},
    wakeups: 0,
    cursorsExpired: 0,
  } as HealthReport["changes"];
  return {
    ...health,
    class: overallHealthClass(jobs, thresholds, sinks),
    jobs,
    feeds,
    thresholds,
    sinks,
    changes,
    withheld: true,
  };
}

export function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function optionalWholeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : fallback;
}

export function optionalBoundedLimit(
  value: unknown,
  fallback: number,
  max: number,
): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

export function parseJsonBody(
  text: string | null,
): Record<string, unknown> | null {
  if (text === null) return null;
  const parsed = attempt("json", "unreadable report body", (): unknown =>
    JSON.parse(text),
  );
  if (!parsed.ok) {
    dropped(
      parsed.failure.cause ?? parsed.failure,
      "unreadable stored report JSON skipped on /feed",
    );
    return null;
  }
  return asObject(parsed.value);
}

export function parseFeedCall(
  request: HubRequest,
): { op: string; params: Record<string, unknown> } | HubResponse {
  if (request.method === "GET") {
    const op = request.query.op ?? "snapshot";
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(request.query)) {
      if (k === "op") continue;
      params[k] = v;
    }
    return { op, params };
  }
  if (request.method !== "POST")
    return codedResponse(405, "method-not-allowed", "feed takes POST or GET");
  const text = new TextDecoder().decode(request.body);
  const parsed = attempt(
    "invalid-json",
    "feed body must be JSON",
    (): unknown => JSON.parse(text),
  );
  if (!parsed.ok)
    return failFeed(400, "invalid-json", "feed request body is not JSON");
  const obj = asObject(parsed.value);
  if (obj === null || typeof obj.op !== "string" || obj.op === "")
    return failFeed(400, "invalid-op", "feed request requires an op string");
  const params = obj.params === undefined ? {} : asObject(obj.params);
  if (params === null)
    return failFeed(400, "invalid-params", "feed params must be an object");
  return { op: obj.op, params };
}
