// The same closed file schemas used by the compiled proposal validators.
import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import common from "../generated/contract/schemas/common.schema.json";
import worker from "../generated/contract/schemas/worker.schema.json";

const references = Object.fromEntries(
  Object.entries(common.$defs).map(([name, schema]) => [
    `common.schema.json#/$defs/${name}`,
    schema,
  ]),
);

export const workerFileSchemas = {
  "followup-verdict": worker.$defs.followupVerdictArtifactContent,
  "pr-draft": worker.$defs.prDraftArtifactContent,
  "review-reply": worker.$defs.reviewReplyArtifactContent,
  "tracker-update": worker.$defs.trackerUpdateArtifactContent,
};

/** Inline the shared definitions in the schema shown to workers. */
export function workerFileSchemaText(kind: Kind): string {
  return JSON.stringify(workerFileSchemas[kind], (_key, value: unknown) =>
    typeof value === "object" &&
    value !== null &&
    "$ref" in value &&
    typeof value.$ref === "string"
      ? references[value.$ref]
      : value,
  );
}

type Kind = keyof typeof workerFileSchemas;

function selectedSchema(kind: Kind, value: unknown) {
  if (
    kind !== "tracker-update" ||
    typeof value !== "object" ||
    value === null ||
    !("updates" in value) ||
    !Array.isArray(value.updates)
  )
    return workerFileSchemas[kind];

  const schema = workerFileSchemas[kind];
  const choices = schema.properties.updates.items.oneOf;
  // Each known action has exactly one shape. Diagnose against that shape.
  return {
    ...schema,
    properties: {
      updates: {
        ...schema.properties.updates,
        items: false,
        prefixItems: value.updates.slice(0, 50).map((update: unknown) => {
          const action =
            typeof update === "object" && update !== null && "action" in update
              ? update.action
              : undefined;
          return (
            choices.find(
              (choice) => choice.properties.action.const === action,
            ) ?? {
              type: "object",
              properties: {
                action: {
                  enum: choices.map((choice) => choice.properties.action.const),
                },
              },
              required: ["action"],
            }
          );
        }),
      },
    },
  };
}

/** Every field name of the schemas: the only names a refusal repeats. */
const FIELD_NAMES = new Set<string>();
JSON.stringify(workerFileSchemas, (key, value: unknown) => {
  if (key === "properties")
    for (const name of Object.keys(value as object)) FIELD_NAMES.add(name);
  return value;
});

/** The path up to the first key that no schema has, which the agent chose. */
function knownPath(path: string): string {
  const parts = path.split("/").slice(1);
  const own = parts.findIndex(
    (part) => !FIELD_NAMES.has(part) && !/^\d{1,9}$/.test(part),
  );
  return (own < 0 ? parts : [...parts.slice(0, own), "(an unknown key)"])
    .map((part) => `/${part}`)
    .join("");
}

/** A schema path and rule, without quoting any of the agent's bytes. */
export function workerFileProblem(kind: Kind, value: unknown): string {
  const [error] = Errors(references, selectedSchema(kind, value), value);
  if (!error) return "does not fit its schema";
  const { keyword, params } = error;
  const instancePath = knownPath(error.instancePath);
  const missing =
    keyword === "required" && "requiredProperties" in params
      ? `/${(params.requiredProperties as string[])[0]}`
      : "";
  return `does not fit its schema at ${instancePath}${missing || (instancePath ? "" : "/")} (${keyword})`;
}

type CorrectionSchema = TSchema & {
  readonly type?: string;
  readonly items?: CorrectionSchema | boolean;
  readonly prefixItems?: readonly CorrectionSchema[];
  readonly properties?: Readonly<Record<string, CorrectionSchema>>;
};

const validField = (schema: TSchema, value: unknown): boolean =>
  Check(references, schema, value);

/** A correction keeps the parts of the original file that already conformed. */
function keepsField(
  schema: CorrectionSchema,
  before: unknown,
  after: unknown,
): boolean {
  if (validField(schema, before)) return isDeepStrictEqual(before, after);
  if (Array.isArray(before) && schema.type === "array")
    return before.every((member, index) => {
      const item = schema.prefixItems?.[index] ?? schema.items;
      return (
        typeof item !== "object" ||
        keepsField(
          item,
          member,
          Array.isArray(after) ? after[index] : undefined,
        )
      );
    });
  if (typeof before !== "object" || before === null || !schema.properties)
    return true;
  return Object.entries(schema.properties).every(([key, field]) =>
    keepsField(
      field,
      Reflect.get(before, key),
      typeof after === "object" && after !== null
        ? Reflect.get(after, key)
        : undefined,
    ),
  );
}

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;

/** A format correction cannot add a write or claim a newly settled arm. */
function keepsEffects(kind: Kind, before: unknown, after: unknown): boolean {
  if (kind === "pr-draft") return true;
  if (kind === "followup-verdict") {
    const earlier = fieldOf(before, "settledArms");
    const corrected = fieldOf(after, "settledArms");
    const settled = new Set(
      (Array.isArray(earlier) ? earlier : [])
        .filter((arm: unknown) => fieldOf(arm, "status") === "settled")
        .map((arm: unknown) => fieldOf(arm, "armId")),
    );
    return (
      Array.isArray(corrected) &&
      corrected.every(
        (arm: unknown) =>
          fieldOf(arm, "status") !== "settled" ||
          settled.has(fieldOf(arm, "armId")),
      )
    );
  }
  const key = kind === "tracker-update" ? "updates" : "replies";
  const earlier = fieldOf(before, key);
  const corrected = fieldOf(after, key);
  if (
    !Array.isArray(earlier) ||
    !Array.isArray(corrected) ||
    earlier.length !== corrected.length
  )
    return false;
  return (
    kind === "review-reply" ||
    earlier.every(
      (update: unknown, index) =>
        fieldOf(update, "action") === fieldOf(corrected[index], "action"),
    )
  );
}

export function keepsWorkerFileDecision(
  kind: Kind,
  before: unknown,
  after: unknown,
): boolean {
  return (
    keepsEffects(kind, before, after) &&
    keepsField(selectedSchema(kind, before), before, after)
  );
}
