// Scope: the slot counts of a host in the viewer definitions of the hosted hub
// contract, declared in design/hub-protocol/schemas/viewer.schema.json.
import { type TProperties, Type } from "typebox";
import { BoundedCode, OneOf } from "../portable.ts";

/** A host reports the three slot counts together. */
export function capacityEntry(properties: TProperties) {
  const count = Type.Integer({ minimum: 0, maximum: 200 });
  return OneOf(
    [count, Type.Null()].map((slots) =>
      Type.Object(
        {
          ...properties,
          limitedBy: Type.Optional(BoundedCode),
          totalSlots: slots,
          usedSlots: slots,
          availableSlots: slots,
        },
        { additionalProperties: false },
      ),
    ),
  );
}
