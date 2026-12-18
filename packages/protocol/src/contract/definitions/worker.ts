// Scope: the worker definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/worker.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { definitions as part1 } from "./worker-1.ts";
import { definitions as part2 } from "./worker-2.ts";

export const worker: ContractDocument = {
  file: "worker.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/worker.schema.json",
  title:
    "Hosted Hub Protocol Boundary 5: Local Plugin, Harness and Worker Frames",
  definitions: merge([part1, part2]),
};
