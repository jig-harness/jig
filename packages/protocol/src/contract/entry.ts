// Scope: the hosted hub contract as a reader uses it: the generated types,
// and the compiled validators and type guards, all from src/contract.
export * from "../../generated/contract/index.ts";
export {
  accountWallReason,
  accountWallsFor,
  unplacedReason,
} from "./decline-evidence.ts";

/** HTTP clients opt in before receiving the optional Work timing fields. */
export const WORK_TIMING_ACCEPT =
  'application/json; profile="urn:jig:work-timing"';
