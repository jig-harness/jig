/**
 * Load design/hub-protocol/page-admission-cases.json and replay each case
 * against a page admission model. Every launch case is decided at
 * `effect.reserve` and again at `effect.consume`, where the reservation is
 * already recorded and any inventory named in `expireBeforeConsume` expired.
 */
import { readFileSync } from "node:fs";
import { isRecord } from "../../lib/record.ts";
import * as reference from "./hub-page-admission.ts";
import type {
  Assignment,
  HubState,
  Inventory,
  Launch,
  LaunchTarget,
  Settlement,
} from "./hub-page-admission.ts";

export type Model = Pick<
  typeof reference,
  "reserve" | "consume" | "settle" | "propose"
>;

interface PageSpec {
  inventory: string;
  offset: number;
  count: number;
  predecessor: string | null;
  total?: number;
  digestOf?: string[];
}

interface LaunchSpec {
  reservationId: string;
  workflow: string;
  status?: Launch["status"];
  consumedSeq?: number;
  page?: PageSpec;
  settled?: { kind: string; exitCode?: number; pageResult?: string };
}

interface Common {
  id: string;
  description: string;
  launches: LaunchSpec[];
  served?: string[];
  expired?: string[];
}

interface LaunchCase extends Common {
  launch: LaunchSpec;
  expireBeforeConsume?: string[];
  /** No reserve expectation: the Hub mints reservation IDs, so a case about
   * an existing reservation is decided at consume only. */
  expect: { reserve?: string; consume: string };
}

interface SettlementCase extends Common {
  reservationId: string;
  settlement: { kind: string; exitCode?: number; pageResult?: string };
  expect: string;
}

interface ProposalCase extends Common {
  expect: string;
}

type InventorySpec = Omit<Inventory, "digest" | "current">;

export interface PageCases {
  inventories: Record<string, InventorySpec>;
  launchCases: LaunchCase[];
  settlementCases: SettlementCase[];
  proposalCases: ProposalCase[];
  problem?: string;
}

/** The operations each kind of case guards. */
export const GUARDS = {
  launchCases: ["OP-EFF-01", "OP-EFF-02"],
  settlementCases: ["OP-EFF-04"],
  proposalCases: ["OP-HOST-07"],
} as const;

function isPageCases(value: unknown): value is PageCases {
  return (
    isRecord(value) &&
    isRecord(value.inventories) &&
    Object.keys(GUARDS).every((key) => Array.isArray(value[key]))
  );
}

/** The case file, or an empty set carrying the reason it could not load. */
export function loadPageCases(path: string): PageCases {
  let value: unknown;
  let cause = "its top level lacks inventories or a case list";
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
  }
  if (isPageCases(value)) return value;
  return {
    inventories: {},
    launchCases: [],
    settlementCases: [],
    proposalCases: [],
    problem: `${path}: not a page admission case set (${cause})`,
  };
}

/** Every case id with the operations it guards, in file order. */
export function caseIds(
  cases: PageCases,
): { id: string; guards: readonly string[] }[] {
  return [
    ...cases.launchCases.map((c) => ({
      id: c.id,
      guards: GUARDS.launchCases.filter(
        (op) => op === "OP-EFF-02" || c.expect.reserve !== undefined,
      ),
    })),
    ...cases.settlementCases.map(({ id }) => ({
      id,
      guards: GUARDS.settlementCases,
    })),
    ...cases.proposalCases.map(({ id }) => ({
      id,
      guards: GUARDS.proposalCases,
    })),
  ];
}

function assignment(cases: PageCases, page: PageSpec): Assignment {
  const occurrences = cases.inventories[page.inventory]?.occurrences ?? [];
  const own = occurrences.slice(page.offset, page.offset + page.count);
  return {
    inventoryDigest: page.inventory,
    offset: page.offset,
    count: page.count,
    total: page.total ?? occurrences.length,
    orderId: `order-${page.offset}`,
    assignmentDigest: reference.pageDigest(page.digestOf ?? own),
    predecessorReservationId: page.predecessor,
  };
}

function target(cases: PageCases, spec: LaunchSpec): LaunchTarget {
  return spec.page
    ? {
        workflow: spec.workflow,
        reviewAssignment: assignment(cases, spec.page),
      }
    : { workflow: spec.workflow };
}

function settlement(
  page: Assignment | undefined,
  spec: NonNullable<LaunchSpec["settled"]>,
): Settlement {
  if (spec.kind !== "launch-exited")
    return { kind: spec.kind as "definite-refusal" | "confirmed-absent" };
  const result =
    spec.pageResult === "own"
      ? page?.assignmentDigest
      : spec.pageResult === undefined
        ? undefined
        : reference.pageDigest([spec.pageResult]);
  return {
    kind: "launch-exited",
    exitCode: spec.exitCode ?? 0,
    ...(result === undefined ? {} : { pageResult: result }),
  };
}

function launch(cases: PageCases, spec: LaunchSpec): Launch {
  const t = target(cases, spec);
  const status = spec.status ?? "consumed";
  return {
    reservationId: spec.reservationId,
    target: t,
    status,
    ...(status === "consumed" ? { consumedSeq: spec.consumedSeq ?? 1 } : {}),
    ...(spec.settled
      ? { settlement: settlement(t.reviewAssignment, spec.settled) }
      : {}),
  };
}

function state(
  cases: PageCases,
  c: Common,
  extra: { launches?: Launch[]; expired?: string[] } = {},
): HubState {
  const expired = new Set([...(c.expired ?? []), ...(extra.expired ?? [])]);
  const served = c.served ?? ["inv-a"];
  return {
    inventories: served.map((name) => ({
      ...(cases.inventories[name] ?? { occurrences: [], pages: [] }),
      summaryFindings: cases.inventories[name]?.summaryFindings ?? 0,
      digest: name,
      current: !expired.has(name),
    })),
    launches: [
      ...c.launches.map((l) => launch(cases, l)),
      ...(extra.launches ?? []),
    ],
  };
}

function launchProblems(
  cases: PageCases,
  c: LaunchCase,
  model: Model,
): string[] {
  const t = target(cases, c.launch);
  const id = c.launch.reservationId;
  const reserved = c.launches.some((l) => l.reservationId === id)
    ? []
    : [{ reservationId: id, target: t, status: "reserved" as const }];
  const got = {
    reserve:
      c.expect.reserve === undefined
        ? undefined
        : model.reserve(state(cases, c), id, t),
    consume: model.consume(
      state(cases, c, {
        launches: reserved,
        expired: c.expireBeforeConsume ?? [],
      }),
      id,
    ),
  };
  return (["reserve", "consume"] as const).flatMap((step) =>
    got[step] === c.expect[step]
      ? []
      : [`${c.id}: ${step} decided ${got[step]}, expected ${c.expect[step]}`],
  );
}

/** Each case that serves an inventory the case file does not define. */
function unknownInventories(cases: PageCases): string[] {
  const all = [
    ...cases.launchCases,
    ...cases.settlementCases,
    ...cases.proposalCases,
  ];
  return all.flatMap((c) =>
    (c.served ?? ["inv-a"])
      .filter((name) => !Object.hasOwn(cases.inventories, name))
      .map((name) => `${c.id}: serves unknown inventory ${name}`),
  );
}

/** Every case the model decides differently from its recorded expectation. */
export function runPageCases(
  cases: PageCases,
  model: Model = reference,
): string[] {
  const seen = new Set<string>();
  const duplicate = caseIds(cases).flatMap(({ id }) => {
    const repeated = seen.has(id);
    seen.add(id);
    return repeated ? [`${id}: case id listed twice`] : [];
  });
  const settled = cases.settlementCases.flatMap((c) => {
    const page = c.launches.find((l) => l.reservationId === c.reservationId);
    const own = page?.page ? assignment(cases, page.page) : undefined;
    const got = model.settle(
      state(cases, c),
      c.reservationId,
      settlement(own, c.settlement),
    );
    return got === c.expect
      ? []
      : [`${c.id}: settlement decided ${got}, expected ${c.expect}`];
  });
  const proposed = cases.proposalCases.flatMap((c) => {
    const got = model.propose(state(cases, c));
    return got === c.expect
      ? []
      : [`${c.id}: proposal decided ${got}, expected ${c.expect}`];
  });
  return [
    ...(cases.problem ? [cases.problem] : []),
    ...duplicate,
    ...unknownInventories(cases),
    ...cases.launchCases.flatMap((c) => launchProblems(cases, c, model)),
    ...settled,
    ...proposed,
  ];
}
