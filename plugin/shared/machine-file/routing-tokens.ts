/** The closed lists the machine file and the routing section share. */

/** The complexity tiers a route may name, lightest first. */
export const TIERS = ["simple", "standard", "complex"] as const;
export type Tier = (typeof TIERS)[number];

/**
 * A model name a runtime takes: one token that is safe as an argv operand and
 * in a driver log. Kept here so every routing and pass-model entry point
 * applies the same boundary.
 */
export const MODEL_TOKEN_PATTERN =
  /^(?!-)[^\p{Cc}\p{Cs}\p{Bidi_Control}\s,;=]+$/u;
