// Runs beside an installed poller bundle: one poll of a scripted forge. The
// test signs and sends each request, as a deployment's own transport would.
import type { ForgeObservation } from "../../packages/protocol/src/contract/entry.ts";

const entry = new URL("integration/main.js", import.meta.url).href;
const { poll }: typeof import("../../packages/integration/src/main.ts") =
  await import(entry);

export interface PollSetup {
  readonly checkpointPath: string;
  readonly repair: boolean;
  /** Each page's cursor is its index; the first page has none. */
  readonly pages: readonly {
    readonly observations: ForgeObservation[];
    readonly gap: boolean;
  }[];
}

class RepairPollerError extends Error {
  override name = "RepairPollerError";
}

const isSetup = (value: unknown): value is PollSetup =>
  typeof value === "object" && value !== null && "pages" in value;
const setup: unknown = JSON.parse(process.argv[2] ?? "null");
if (!isSetup(setup)) throw new RepairPollerError("expected the poll's setup");
const { pages } = setup;
const reads: (string | null)[] = [];
const result = await poll({
  target: {
    hubInstanceId: "test-hub",
    credentialId: "private-reader",
    sourceInstanceId: "forge",
    scope: "owner/repository",
    factFamily: "forge",
  },
  checkpointPath: setup.checkpointPath,
  repair: setup.repair,
  limits: {
    maxPages: 10,
    pageItems: 10,
    minReadIntervalMs: 1,
    timeoutMs: 8_000,
    maxSpend: 10,
  },
  source: {
    kind: "observations",
    readCost: 1,
    async readPage({ cursor, repair }) {
      reads.push(cursor);
      const at = Number(cursor ?? 0);
      const page = pages[at];
      const next = String(at + 1);
      return {
        kind: "forge.observed",
        observations: page?.observations ?? [],
        nextCursor: page ? next : cursor,
        done: repair ? next === repair.until : at >= pages.length - 1,
        gap: page?.gap ?? false,
      };
    },
  },
  send({ path, body }) {
    const { promise, resolve } = Promise.withResolvers<string>();
    process.once("message", resolve);
    process.send?.({ path, body });
    return promise;
  },
});
process.send?.({ result, reads });
process.disconnect?.();
