// Scope: the worker definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/worker.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { workerPart1 } from "./worker-1.ts";
import { workerPart2 } from "./worker-2.ts";
import { workerPart3 } from "./worker-3.ts";

export const worker: ContractDocument = {
  file: "worker.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/worker.schema.json",
  title:
    "Hosted Hub Protocol Boundary 5: Local Plugin, Harness and Worker Frames",
  definitions: merge([workerPart1, workerPart2, workerPart3]),
};
