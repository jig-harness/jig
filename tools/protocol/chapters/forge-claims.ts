/**
 * The chapter on the forge claims: the takeover claim and the merge-ready
 * announcement, generated from their kinds in the records registry and their
 * table (`FORGE_CLAIM_FIELDS`). The follow-up claim, a forge claim too, has a
 * chapter of its own (`followup-claim.ts`).
 *
 * Its values are each kind and its markers and each claim's fields; each
 * claim's schema is published from the shape its reader validates against
 * (`forge-claim-shapes.ts`).
 */
import { Defect } from "../../../plugin/shared/errors.ts";
import { envelopeShape } from "../../../plugin/shared/records/envelope-shape.ts";
import {
  MERGE_READY_PAYLOAD_SHAPE,
  TAKEOVER_GENERATION_SHAPE,
  TAKEOVER_LEGACY_SHAPE,
  TAKEOVER_PAYLOAD_SHAPE,
} from "../../../plugin/shared/records/forge-claim-shapes.ts";
import {
  FORGE_CLAIM_FIELDS,
  type ForgeClaimField,
  type ForgeClaimKindName,
} from "../../../plugin/shared/records/forge-claim-values.ts";
import {
  type RecordKind,
  recordKind,
} from "../../../plugin/shared/records/registry.ts";
import { s } from "../../../plugin/shared/shapes.ts";
import type { Chapter, DataValue, FieldSpec } from "../chapter.ts";
import { table } from "../markdown.ts";
import { recordKindsTable } from "../record-kinds.ts";

const REGISTRY = "plugin/shared/records/registry.ts";
const VALUES = "plugin/shared/records/forge-claim-values.ts";

/** The registry's kinds the chapter takes, in the order it lists them. */
export const FORGE_CLAIM_KINDS = Object.keys(
  FORGE_CLAIM_FIELDS,
) as ForgeClaimKindName[];

const ticked = (text: string) => `\`${text}\``;

function kindOf(name: string): RecordKind {
  const kind = recordKind(name);
  if (kind === undefined)
    throw new Defect(`the records registry holds no ${name}`);
  return kind;
}

const kinds = () => FORGE_CLAIM_KINDS.map(kindOf);

/** Every claim's fields, claim by claim in the kinds' order. */
const fields = () =>
  FORGE_CLAIM_KINDS.flatMap((claim) =>
    Object.entries(
      FORGE_CLAIM_FIELDS[claim] as Record<string, ForgeClaimField>,
    ).map(([name, f]) => ({ claim, name, ...f })),
  );

const typeText = (f: ForgeClaimField) =>
  f.nullable === true ? `${f.type} or null` : f.type;

const kindsTable = () => recordKindsTable(kinds());

function fieldsTable(): string {
  return table(
    ["Claim", "Field", "Type", "Carried", "Meaning"],
    fields().map((f) => [
      ticked(f.claim),
      ticked(f.name),
      typeText(f),
      f.carried,
      f.meaning,
    ]),
  );
}

const FIELDS: Readonly<Record<string, FieldSpec>> = {
  kind: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description:
      "record for a claim's kind in the records registry, marker for one of its hidden markers, and field for a field of its record.",
  },
  claim: {
    type: "string",
    nullable: false,
    required: true,
    identifies: true,
    description:
      "The registered name of the claim's kind the value belongs to: drive-takeover-claim or drive-merge-ready.",
  },
  name: {
    type: "string",
    nullable: false,
    required: true,
    identifies: true,
    description:
      "The kind's registered name, one hidden marker as its comment opens after `<!-- `, or a field's name.",
  },
  type: {
    type: "string",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "For a field, the JSON type of its value (string, integer, boolean, object, or string[] for a list of strings); null for every other value.",
  },
  nullable: {
    type: "boolean",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "For a field, whether null is a value it may carry; null for every other value.",
  },
  carried: {
    type: "string",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "For a field, which of the kind's claims carry it: always or sometimes. Null for every other value.",
  },
  version: {
    type: "integer",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "For a record, the version Jig's writers write now, which its envelope's v carries; null otherwise.",
  },
  key: {
    type: "string",
    nullable: true,
    required: true,
    identifies: false,
    description:
      "For a record, the whole shape of its envelope's key as a regular expression; null otherwise.",
  },
  meaning: {
    type: "string",
    nullable: false,
    required: true,
    identifies: false,
    description:
      "What it means to a reader that meets it, and what that reader does with it.",
  },
};

const NONE = {
  type: null,
  nullable: null,
  carried: null,
  version: null,
  key: null,
} as const;

function values(): DataValue[] {
  return [
    ...kinds().flatMap((k) => [
      {
        kind: "record",
        claim: k.name,
        name: k.name,
        ...NONE,
        version: k.version,
        key: k.key?.source ?? null,
        meaning: k.meaning,
      },
      ...(k.markers ?? []).map((marker) => ({
        kind: "marker",
        claim: k.name,
        name: marker,
        ...NONE,
        meaning: k.meaning,
      })),
    ]),
    ...fields().map((f) => ({
      kind: "field",
      claim: f.claim,
      name: f.name,
      ...NONE,
      type: f.type,
      nullable: f.nullable === true,
      carried: f.carried,
      meaning: f.meaning,
    })),
  ];
}

/**
 * A takeover claim in the envelope, its key `takeover:<generation>`, or in
 * the form written before the envelope, which still reads.
 */
const TAKEOVER_RECORD_SHAPE = s.union([
  s.intersection(
    envelopeShape(kindOf("drive-takeover-claim")),
    s.intersection(
      s.object({ generation: TAKEOVER_GENERATION_SHAPE }),
      TAKEOVER_PAYLOAD_SHAPE,
    ),
  ),
  TAKEOVER_LEGACY_SHAPE,
]);

/** A merge-ready announcement's record: the envelope, its key naming the head. */
const MERGE_READY_RECORD_SHAPE = s.intersection(
  envelopeShape(kindOf("drive-merge-ready")),
  MERGE_READY_PAYLOAD_SHAPE,
);

export const FORGE_CLAIMS_CHAPTER: Chapter = {
  schemas: [
    { name: "drive-takeover-claim", shape: TAKEOVER_RECORD_SHAPE },
    { name: "drive-merge-ready", shape: MERGE_READY_RECORD_SHAPE },
  ],
  id: "forge-claims",
  title: "Forge claims: takeover and merge-ready",
  summary:
    "The claims a driver posts on a pull request: its takeover of another clone's drive, and its announcement that a head is safe to merge.",
  version: 1,
  status: "provisional",
  planItems: [{ item: 49, epic: 865 }],
  module: "tools/protocol/chapters/forge-claims.ts",
  sections: [
    { source: `${REGISTRY}#RECORD_KINDS`, render: kindsTable },
    { source: `${VALUES}#FORGE_CLAIM_FIELDS`, render: fieldsTable },
  ],
  fields: FIELDS,
  values,
  takes: () => [
    ...FORGE_CLAIM_KINDS.map((k) => `${REGISTRY}#RECORD_KINDS.${k}`),
    ...fields().map((f) => `${VALUES}#FORGE_CLAIM_FIELDS.${f.claim}.${f.name}`),
  ],
  excluded: [],
};
