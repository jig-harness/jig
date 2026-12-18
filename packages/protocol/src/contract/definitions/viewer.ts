// Scope: the viewer definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/viewer.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { definitions as part1 } from "./viewer-1.ts";
import { definitions as part2 } from "./viewer-2.ts";

export const viewer: ContractDocument = {
  file: "viewer.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/viewer.schema.json",
  title:
    "Hosted Hub Protocol Boundary 3: Viewer Feeds, Snapshots, Operator Verbs and Watch Stream",
  definitions: merge([part1, part2]),
};
