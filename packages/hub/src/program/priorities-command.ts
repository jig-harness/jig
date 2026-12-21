// Scope: the administrator's `priorities` command: show which records order the
// issues and what started this week, and keep or remove the owner's individual
// record. Everything that is wrong with a record is refused by name, and nothing
// is recorded then.
import type { HubClock } from "../core/clock.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import {
  type Input,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";
import type { IssueSource } from "./issue-offers.ts";
import { createPriorities, type Priorities } from "./priorities.ts";
import {
  type PrioritiesOverview,
  prioritiesOverview,
  type PrioritiesOverviewOptions,
} from "./priorities-overview.ts";
import { individualRecord, ownerWeights } from "./priority-records.ts";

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

export interface PrioritiesCommandOptions extends PrioritiesOverviewOptions {
  readonly storage: PrioritiesOverviewOptions["storage"] &
    Pick<RecoveredHubStorage, "keepOwnerPriorities" | "removeOwnerPriorities">;
}

export function createPrioritiesCommand({
  storage,
  clock,
  priorities,
}: PrioritiesCommandOptions) {
  const show = () => prioritiesOverview({ storage, clock, priorities });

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

/** The order, the command and the overview of one running Hub. Without a source of issues
 * there is nothing to order. */
export function connectPriorities(
  storage: RecoveredHubStorage,
  clock: Pick<HubClock, "wallMs">,
  source: IssueSource | undefined,
): {
  readonly order?: Priorities;
  readonly command?: PrioritiesCommand;
  readonly overview?: () => PrioritiesOverview;
} {
  if (!source) return {};
  const order = createPriorities({ storage, clock, source });
  const options = { storage, clock, priorities: order };
  return {
    order,
    command: createPrioritiesCommand(options),
    overview: () => prioritiesOverview(options),
  };
}
