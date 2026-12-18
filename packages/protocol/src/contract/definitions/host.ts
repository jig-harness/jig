// Scope: the host definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/host.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { definitions as part1 } from "./host-1.ts";
import { definitions as part2 } from "./host-2.ts";

export const host: ContractDocument = {
  file: "host.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/host.schema.json",
  title:
    "Hosted Hub Protocol Boundary 4: Host Feed, Resync, Claims, Leases, Results and Owner Duties",
  definitions: merge([part1, part2]),
};
