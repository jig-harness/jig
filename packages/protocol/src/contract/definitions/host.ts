// Scope: the host definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/host.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { hostPart1 } from "./host-1.ts";
import { hostPart2 } from "./host-2.ts";

export const host: ContractDocument = {
  file: "host.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/host.schema.json",
  title:
    "Hosted Hub Protocol Boundary 4: Host Feed, Resync, Claims, Leases, Results and Owner Duties",
  definitions: merge([hostPart1, hostPart2]),
};
