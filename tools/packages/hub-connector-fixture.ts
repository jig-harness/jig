// Scope: an enrolled private connector and its Hub, for the tests of what the
// connector may report. Both run the programs' own code over loopback HTTP.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { createHubTransport } from "../../packages/integration/src/hub-transport.ts";
import type { IntakeTransport } from "../../packages/integration/src/intake.ts";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import { integration } from "../../packages/protocol/src/bindings/integration.ts";
import type { HostScope } from "../../packages/protocol/src/contract/entry.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { issueRead, readCommit } from "../design/hub-storage-read-fixture.ts";
import {
  openHost,
  request,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

export const TRACKER = trackerPartition("tracker");

type Binding = NonNullable<HostScope["sourceBindings"]>[number];

export const trackerBinding = {
  sourceInstanceId: "tracker",
  scope: "team",
  factFamilies: ["tracker", "inventory"],
  trackerFactFamilies: ["issue-state"],
} satisfies Binding;

export const reportingScope = (
  sourceBindings: Binding[] = [trackerBinding],
): HostScope => ({ repositories: [], queues: [], sourceBindings });

export interface Envelope {
  readonly kind: string;
  readonly id: string;
  readonly replyTo?: string;
  readonly payload: Record<string, unknown>;
}

/** Requests over one connector's transport. `name` keeps their IDs apart. */
export function connectorCalls(name: string, send: IntakeTransport) {
  const { signal } = new AbortController();
  let sent = 0;

  /** Send one message and read the reply, a refusal included. */
  async function call(
    kind: string,
    payload: object,
    id = `${name}-${++sent}`,
  ): Promise<Envelope> {
    const route = (integration.routes[kind] ?? host.routes[kind])?.endpoints[0];
    expect(route, kind).toBeDefined();
    const message = {
      kind,
      v: 1,
      id,
      payload: { idempotencyKey: id, ...payload },
    };
    return JSON.parse(
      await send(
        {
          path: route?.path ?? "",
          method: "POST",
          body: JSON.stringify(message),
        } as Parameters<typeof send>[0],
        signal,
      ),
    );
  }
  return { call };
}

/** Join as an integration and speak with the credential that gave. */
export async function enrollConnector(
  scratch: Scratch,
  hub: TestHub,
  name = "connector",
  scope = reportingScope(),
) {
  const machine = openHost(scratch, hub, name);
  const { hostId } = await machine.join(
    { ...request, role: "integration", label: name, scope },
    { ownerEligible: false },
  );
  const enrollmentFile = join(
    scratch.directory,
    name,
    `${hub.pin.instanceId}.json`,
  );
  const send = createHubTransport({
    enrollmentFile,
    target: { hubInstanceId: hub.pin.instanceId, credentialId: hostId },
    now: scratch.clock.now,
  });
  const { call } = connectorCalls(name, send);
  return {
    machine,
    hostId,
    enrollmentFile,
    call,
    /** Start a scan of the tracker and return its boundary. */
    async scan(id?: string) {
      const reply = await call(
        "intake.inventory.start",
        {
          sourceInstanceId: "tracker",
          scope: "team",
          factFamily: "tracker",
        },
        id,
      );
      expect(reply).toMatchObject({ kind: "intake.inventory.boundary" });
      return reply.payload as {
        scanBoundaryId: string;
        grantRevision: number;
        baselineEvidenceRevision: number;
        issuedAtMs: number;
        expiresAtMs: number;
      };
    },
  };
}

export type Connector = Awaited<ReturnType<typeof enrollConnector>>;

export const issue = (itemId: string, sourceRevision = 1, state = "open") => ({
  sourceInstanceId: "tracker",
  namespace: "team",
  itemId,
  sourceRevision,
  observedAtMs: 1_700_000_000_000,
  state,
});

export const refusal = (code: string) =>
  expect.objectContaining({
    kind: "error",
    payload: expect.objectContaining({ code }),
  });

/** The Hub read these issues itself, so each has a known row. */
export async function knowIssues(
  hub: TestHub,
  ids: readonly string[],
  facts: Parameters<typeof issueRead>[0] = {},
  repositoryId?: string,
) {
  await hub.hub.addPartition(TRACKER);
  for (const itemId of ids)
    expect(
      await hub.hub.recordTrustedRead(
        readCommit(
          hub.hub.captureSourceTarget({
            partition: TRACKER,
            target: JSON.stringify(["team", itemId]),
          }),
          [issueRead({ ...facts, itemId }, repositoryId)],
        ),
      ),
    ).toMatchObject({ ok: true, changed: true });
}

/** The rows of the Hub's database that a connector's requests can change. */
export function openRows(hub: TestHub) {
  const db = new Database(hub.config.databasePath, { readonly: true });
  return {
    known: () =>
      Object.fromEntries(
        db
          .query<{ item: string }, []>(
            "SELECT item FROM source_item ORDER BY item",
          )
          .all()
          .map(({ item }) => [
            JSON.parse(item)[1],
            hub.hub.sourceItem(TRACKER, item)?.verification,
          ]),
      ),
    observed: () =>
      db
        .query<{ item: string; revision: number }, []>(
          "SELECT json_extract(details,'$.observation.itemId') AS item,revision FROM observation WHERE json_extract(details,'$.trust')='connector' ORDER BY item,revision",
        )
        .all()
        .map(({ item, revision }) => [item, revision]),
    [Symbol.dispose]: () => db.close(),
  };
}
