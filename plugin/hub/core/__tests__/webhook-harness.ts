/**
 * Webhook intake over real `bun:sqlite` storage and the fake ports for the
 * rest, for the core's intake and redrive tests: deliveries signed as
 * GitHub and Linear sign them, sent through the webhook listener's route
 * table as one unit each.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, type Outcome } from "../../../shared/outcome.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../../storage/storage.ts";
import type { HubEvent } from "../observability.ts";
import type { HubPorts } from "../ports.ts";
import { emptyRoutes, listenerHandlers } from "../routes.ts";
import type { HubResponse } from "../serving.ts";
import { runUnit } from "../unit.ts";
import type { WebhookSource } from "../webhook-operations.ts";
import { signBody } from "../webhook-signature.ts";
import { webhookRoutes } from "../webhooks.ts";
import { type FakePorts, fakePorts } from "./fake-ports.ts";

const T0 = 1_800_000_000_000;
const encoder = new TextEncoder();

export interface Delivered {
  readonly status: number;
  readonly body: {
    acknowledged?: boolean;
    outcome?: string;
    delivery?: string;
    error?: { code: string; reason?: string };
  };
}

export interface IntakeHarness {
  readonly ports: FakePorts;
  readonly events: HubEvent[];
  /** The secrets each source verifies with; a test replaces them. */
  readonly secrets: Record<WebhookSource, string[]>;
  /** Sends one delivery through the webhook listener. */
  send(
    source: WebhookSource,
    body: Uint8Array | string,
    headers: Record<string, string>,
    method?: string,
  ): Promise<Delivered>;
  /** A GitHub delivery of `payload`, signed with `secret`. */
  github(
    payload: unknown,
    deliveryId: string,
    options?: { secret?: string; event?: string },
  ): Promise<Delivered>;
  /** A Linear delivery of `payload` (its timestamp the clock's unless it names one), signed with `secret`. */
  linear(
    payload: Record<string, unknown>,
    deliveryId: string,
    secret?: string,
  ): Promise<Delivered>;
  /** Rows of a table, as plain objects. */
  rows(table: string): Record<string, unknown>[];
  close(): void;
}

/** The headers GitHub sends with a body signed by `secret`. */
export async function githubHeaders(
  body: Uint8Array,
  deliveryId: string,
  secret: string,
  event = "push",
): Promise<Record<string, string>> {
  return {
    "x-hub-signature-256": `sha256=${await signBody(secret, body)}`,
    "x-github-delivery": deliveryId,
    "x-github-event": event,
  };
}

/** Intake over a fresh database, serving both sources with `queues` as Linear's, and `bodyBudget` bytes of bodies a partition when given. */
export function intakeHarness(
  queues: readonly string[] = ["ENG"],
  provider?: (source: WebhookSource) => Outcome<readonly string[], string>,
  bodyBudget?: number,
  githubOwners?: readonly string[],
): IntakeHarness {
  const scratch = mkdtempSync(join(tmpdir(), "hub-intake-"));
  const opened = openHubSqlite(join(scratch, "hub.sqlite"));
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  const base = fakePorts(T0);
  const events: HubEvent[] = [];
  const observed = base.observability;
  const ports: FakePorts = Object.assign(base, {
    storage: createStorage(sqlite.db, sqlite),
    observability: {
      ...observed,
      event: (
        context: Parameters<HubPorts["observability"]["event"]>[0],
        event: HubEvent,
      ) => {
        events.push(event);
        return observed.event(context, event);
      },
    },
  });
  const secrets: Record<WebhookSource, string[]> = {
    github: ["github-secret"],
    linear: ["linear-secret"],
  };
  const routes = webhookRoutes(ports, {
    sources: ["github", "linear"],
    secrets: async (
      _context,
      source,
    ): Promise<Outcome<readonly string[], string>> =>
      provider === undefined ? ok(secrets[source]) : provider(source),
    linearQueues: queues,
    ...(githubOwners === undefined ? {} : { githubOwners }),
    ...(bodyBudget === undefined ? {} : { bodyBudget }),
  });
  const handler = listenerHandlers({
    ...emptyRoutes(),
    webhooks: routes,
  }).webhook;
  const send: IntakeHarness["send"] = async (
    source,
    body,
    headers,
    method = "POST",
  ) => {
    const bytes = typeof body === "string" ? encoder.encode(body) : body;
    const answered = await runUnit(
      ports,
      { name: `webhook:${source}`, timeoutMs: 10_000 },
      (context) =>
        handler(context, {
          method,
          path: `/webhooks/${source}`,
          query: {},
          credential: null,
          signatureHeaders: headers,
          body: bytes,
          receivedAt: ports.clock.now(),
        }),
    );
    if (!answered.ok)
      throw new Error(`the unit failed: ${JSON.stringify(answered.failure)}`);
    const response: HubResponse = answered.value;
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return {
    ports,
    events,
    secrets,
    send,
    github: async (payload, deliveryId, options = {}) => {
      const body = encoder.encode(JSON.stringify(payload));
      return send(
        "github",
        body,
        await githubHeaders(
          body,
          deliveryId,
          options.secret ?? (secrets.github.at(-1) as string),
          options.event,
        ),
      );
    },
    linear: async (payload, deliveryId, secret) => {
      const body = encoder.encode(
        JSON.stringify({ webhookTimestamp: ports.clock.now(), ...payload }),
      );
      return send("linear", body, {
        "linear-signature": await signBody(
          secret ?? (secrets.linear.at(-1) as string),
          body,
        ),
        "linear-delivery": deliveryId,
      });
    },
    rows: (table) =>
      sqlite.client.query(`select * from ${table}`).all() as Record<
        string,
        unknown
      >[],
    close: () => {
      sqlite.close();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
