// The same closed file schemas used by the compiled proposal validators.
import { Errors } from "typebox/value";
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

/** A schema path and rule, without quoting any of the agent's bytes. */
export function workerFileProblem(kind: Kind, value: unknown): string {
  const [error] = Errors(references, selectedSchema(kind, value), value);
  if (!error) return "does not fit its schema";
  const { instancePath, keyword, params } = error;
  const missing =
    keyword === "required" && "requiredProperties" in params
      ? `/${(params.requiredProperties as string[])[0]}`
      : "";
  return `does not fit its schema at ${instancePath}${missing || (instancePath ? "" : "/")} (${keyword})`;
}
