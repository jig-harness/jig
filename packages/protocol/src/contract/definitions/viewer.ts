import { viewerAnswer } from "./viewer-answer.ts";
import { viewerAreaParts } from "./viewer-areas.ts";
import { viewerPublication } from "./viewer-publication.ts";
// Scope: the viewer definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/viewer.schema.json, kept in parts by size.
import { type ContractDocument, merge } from "../portable.ts";
import { viewerPart1 } from "./viewer-1.ts";
import { viewerPart2 } from "./viewer-2.ts";
import { viewerPart3 } from "./viewer-3.ts";
import { viewerHoldParts } from "./viewer-holds.ts";
import { viewerRoundParts } from "./viewer-rounds.ts";

export const viewer: ContractDocument = {
  file: "viewer.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/viewer.schema.json",
  title:
    "Hosted Hub Protocol Boundary 3: Viewer Feeds, Snapshots, Operator Verbs and Watch Stream",
  definitions: merge([
    viewerPart1,
    viewerRoundParts,
    viewerAreaParts,
    viewerHoldParts,
    viewerPart2,
    viewerPart3,
    viewerPublication,
    viewerAnswer,
  ]),
};
