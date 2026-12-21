// Scope: the administrator's `priorities` command: show which records order the
// issues and what started this week, and keep or remove the owner's individual
// record. Everything that is wrong with a record is refused by name, and nothing
// is recorded then.
import type { HubClock } from "../core/clock.ts";
import {
  cleanNumber,
  laneShares,
  objectiveShares,
  WEIGHTED_LANES,
} from "../core/eligibility/index.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import {
  type Input,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";
import { grantedHosts, type IssueSource } from "./issue-offers.ts";
import { createPriorities, type Priorities } from "./priorities.ts";
import {
  type GoverningRecord,
  individualRecord,
  ownerWeights,
} from "./priority-records.ts";

const MAX_FILE = 256_000;

const REFUSALS: Readonly<Record<string, string>> = {
  "stale-revision":
    "the Hub holds a newer revision of the individual record; raise the revision",
  "revision-conflict":
    "the Hub holds another record with this revision; raise the revision of the changed one",
};

const refusal = (code: string) =>
  new RefusedCommand(code, REFUSALS[code] ?? "the Hub cannot record it now");

function fileIn(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || !value || value.length > MAX_FILE)
    throw new InvalidCommand(
      `the file with the ${field} is empty or too large`,
    );
  return value;
}

export interface PrioritiesCommandOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "ownerPriorities"
    | "keepOwnerPriorities"
    | "removeOwnerPriorities"
    | "enrollments"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly priorities: Pick<Priorities, "state" | "withoutParent">;
}

export function createPrioritiesCommand({
  storage,
  clock,
  priorities,
}: PrioritiesCommandOptions) {
  /** Where an objective selects issues that no host may start. */
  function unserved(records: readonly GoverningRecord[]): string[] {
    const granted = new Set(
      grantedHosts(storage.enrollments(), clock.wallMs()).flatMap(
        ({ scope }) => scope.repositories,
      ),
    );
    return records.flatMap(({ objectives }) =>
      objectives.flatMap(({ name, selectors }) =>
        [...new Set(selectors.map(({ scope }) => scope))]
          .filter((scope) => !granted.has(scope.toLowerCase()))
          .map(
            (scope) =>
              `${name}: no host may work in ${scope}, so nothing of it starts there`,
          ),
      ),
    );
  }

  /** What is in force, and what started since Monday. */
  function show() {
    const { records, weekStartMs, charges } = priorities.state();
    const { governing, lanes, problems } = records;
    const started = (lane: string, objective?: string) =>
      charges.filter(
        (charge) =>
          charge.lane === lane &&
          (objective === undefined || charge.objective === objective),
      ).length;
    const shares = laneShares(lanes);
    const inForce = [...new Set(governing.values())];
    const owner = storage.ownerPriorities();
    return {
      individual: owner
        ? {
            revision: owner.revision,
            actor: owner.actor,
            keptAtMs: owner.keptAtMs,
          }
        : null,
      records: inForce.map((record) => {
        const { level, scope, revision, objectives } = record;
        return {
          level,
          scope,
          revision,
          repositories: [...governing].flatMap(([repo, governs]) =>
            governs === record ? [repo] : [],
          ),
          objectives: WEIGHTED_LANES.flatMap((lane) => {
            const own = objectives.filter((o) => o.lane === lane);
            const parts = objectiveShares(own);
            return own.map(({ id, name }) => ({
              name,
              lane,
              share: cleanNumber(parts.get(id) ?? 0),
              started: started(lane, id),
            }));
          }),
        };
      }),
      weekStartMs,
      lanes: WEIGHTED_LANES.map((lane) => ({
        lane,
        share: cleanNumber(shares[lane]),
        started: started(lane),
      })),
      urgent: started("urgent"),
      highBugs: started("bug-high"),
      unallocated: started("unallocated"),
      problems: [
        ...problems,
        ...unserved(inForce),
        ...priorities
          .withoutParent()
          .map(
            (issue) =>
              `${issue}: a parent was not read, and no objective names the issue itself, so it goes last`,
          ),
      ],
    };
  }

  async function keep(input: Input, actor: string) {
    const record = individualRecord(fileIn(input, "record"));
    const { unused, ...weights } =
      input.weights === undefined
        ? { unused: [] }
        : ownerWeights(fileIn(input, "weights"));
    const kept = await storage.keepOwnerPriorities({
      revision: record.revision,
      record: JSON.stringify(record),
      actor,
      ...(input.weights === undefined
        ? {}
        : { weights: JSON.stringify(weights) }),
    });
    if (!kept.ok) throw refusal(kept.code);
    return { recorded: kept.changed, unused, ...show() };
  }

  async function remove(actor: string) {
    const removed = await storage.removeOwnerPriorities(actor);
    if (!removed.ok) throw refusal(removed.code);
    return { recorded: removed.changed, ...show() };
  }

  return async (input: Input) => {
    const actor = text(input, "actor");
    if (input.remove === true) return await remove(actor);
    if (input.record !== undefined) return await keep(input, actor);
    if (input.weights !== undefined)
      throw new InvalidCommand("--weights goes with the record in --file");
    return show();
  };
}

export type PrioritiesCommand = ReturnType<typeof createPrioritiesCommand>;

/** The order and the command of one running Hub. Without a source of issues
 * there is nothing to order. */
export function connectPriorities(
  storage: RecoveredHubStorage,
  clock: Pick<HubClock, "wallMs">,
  source: IssueSource | undefined,
): { readonly order?: Priorities; readonly command?: PrioritiesCommand } {
  if (!source) return {};
  const order = createPriorities({ storage, clock, source });
  return {
    order,
    command: createPrioritiesCommand({ storage, clock, priorities: order }),
  };
}
