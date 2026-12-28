// Scope: the portable subset the hosted hub contract is declared in, and the
// document shape the generator reads. Every declaration uses builders that
// emit plain Draft 2020-12 JSON Schema. The generator refuses what has no
// portable meaning: a default or other unlisted keyword, a codec or
// refinement (TypeBox keeps them in markers the JSON form drops), and a
// JavaScript-only type (big integers, undefined and the like).
import { type TSchema, Type } from "typebox";

/**
 * Exactly one of `schemas` holds: JSON Schema `oneOf`. TypeBox's union emits
 * `anyOf`, which would accept a value matching two branches.
 */
export function OneOf(schemas: TSchema[]): TSchema {
  return Type.Unsafe({ oneOf: schemas });
}

/** An extensible lower-case code shared by the host and viewer contracts. */
export const AssigneeNames = Type.Array(
  Type.String({ minLength: 1, maxLength: 128 }),
  { maxItems: 64 },
);

export const BoundedCode = Type.String({
  minLength: 2,
  maxLength: 64,
  pattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$",
});

/** Bounds an opaque map may carry besides its value schema. */
export interface OpaqueMapOptions {
  maxProperties?: number;
  propertyNames?: { pattern: string };
}

/**
 * An object whose keys are data, not field names: external identifiers and
 * labels pass through unchanged, so they follow no naming rule beyond the
 * declared `propertyNames` pattern.
 */
export function OpaqueMap(value: TSchema, options: OpaqueMapOptions): TSchema {
  return Type.Unsafe({
    type: "object",
    additionalProperties: value,
    ...options,
  });
}

/** One schema file of the contract: its definitions in declaration order. */
export interface ContractDocument {
  /** The file name the generated schema is written under and referred to by. */
  file: string;
  /** The schema's `$id`. */
  id: string;
  title: string;
  definitions: Readonly<Record<string, TSchema>>;
}

/** Two parts of one document declare the same definition name. */
export class DefinitionCollision extends Error {
  override name = "DefinitionCollision";
}

/**
 * Joins a document kept in parts. A spread would let a later part silently
 * replace an earlier definition of the same name, so a repeat throws.
 */
export function merge(
  parts: readonly Readonly<Record<string, TSchema>>[],
): Readonly<Record<string, TSchema>> {
  const joined: Record<string, TSchema> = {};
  for (const part of parts)
    for (const [name, schema] of Object.entries(part)) {
      if (Object.hasOwn(joined, name))
        throw new DefinitionCollision(
          `definition ${JSON.stringify(name)} is declared in two parts of one document`,
        );
      joined[name] = schema;
    }
  return joined;
}
