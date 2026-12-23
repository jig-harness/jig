import { type Infer, s } from "../shapes.ts";

/** The host and the time of this observation come from its record envelope. */
export const PICKUP_SESSION_SHAPE = s.string({
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*(?![\\s\\S])",
  maxLength: 200,
});

export const PICKUP_HOLDER_SHAPE = s.object(
  {
    harness: s.nullable(s.string({ minLength: 1, maxLength: 100 })),
    session: s.nullable(PICKUP_SESSION_SHAPE),
    workspace: s.string({ pattern: "^sha256:[0-9a-f]{16}(?![\\s\\S])" }),
  },
  { additionalProperties: false },
);

export type PickupHolder = Infer<typeof PICKUP_HOLDER_SHAPE>;
export const PICKUP_HOLDER_PAYLOAD_SHAPE = s.object({
  holder: PICKUP_HOLDER_SHAPE,
});
