import type { HostStatusRequest } from "../../generated/contract/index.ts";

type Status = HostStatusRequest["payload"];
type Walls = NonNullable<Status["accountWalls"]>;

// The suffix selects entries from accountWalls in this same status sample.
// Keep the reason readable and the selection bounded even at 32 long names.
const WALL_SELECTION = / \[account-walls:([a-f0-9]{8})\]$/;

export function accountWallReason(
  text: string,
  walls: Walls,
  eligible: readonly string[],
): string {
  const mask = walls.reduce(
    (selected, { provider }, index) =>
      selected + (eligible.includes(provider) ? 2 ** index : 0),
    0,
  );
  const suffix = ` [account-walls:${mask.toString(16).padStart(8, "0")}]`;
  return `${text.slice(0, 256 - suffix.length).toWellFormed()}${suffix}`;
}

export function accountWallsFor(
  sample: Status,
  workId: string,
): Walls | undefined {
  const reason = sample.unplacedWork?.find(
    (work) => work.workId === workId,
  )?.reason;
  const selection = reason?.match(WALL_SELECTION)?.[1];
  if (selection === undefined) return undefined;
  const mask = Number.parseInt(selection, 16);
  return (
    sample.accountWalls?.filter((_, index) => (mask & (2 ** index)) !== 0) ?? []
  );
}

export const unplacedReason = (reason: string): string =>
  reason.replace(WALL_SELECTION, "");
