/**
 * The shapes of forge claims' records beside their envelope: the
 * takeover claim and the merge-ready announcement. Each claim's reader
 * (`skills/drive-pr/scripts/lib/state/ledger.ts`,
 * `skills/drive-pr/scripts/lib/announce.ts`) accepts a record only when it
 * fits its shape here, and the Jig Protocol's chapter on forge claims
 * publishes each claim's schema from the same description. What a shape
 * cannot say stays with its reader: that a takeover claim's key repeats its
 * generation, and that an announcement's record and its head marker name one
 * head.
 */
import { s } from "../shapes.ts";

// ----------------------------------------------------------------- takeover

/** The takeover claim's own fields: who claims, from which clone, and the beat its driver will keep. */
export const TAKEOVER_PAYLOAD_FIELDS = {
  actor: s.string(),
  clone: s.string(),
  // Published unrestricted, as older readers accept it; a value that is no
  // whole number above zero reads as absent.
  beatSeconds: s.optional(s.unknown()),
};
export const TAKEOVER_PAYLOAD_SHAPE = s.object(TAKEOVER_PAYLOAD_FIELDS);
/** The ledger generation a takeover claim names, a count from 0. */
export const TAKEOVER_GENERATION_SHAPE = s.integer({ minimum: 0 });
/**
 * A takeover claim written before claims carried the envelope: the claim's
 * fields alone, its generation and time among them, and no `kind`.
 */
export const TAKEOVER_LEGACY_SHAPE = s.object({
  ...TAKEOVER_PAYLOAD_FIELDS,
  generation: TAKEOVER_GENERATION_SHAPE,
  at: s.string(),
  kind: s.optional(s.never()),
});

// -------------------------------------------------------------- merge-ready

/** The announcement carries no field of its own: its key names the head. */
export const MERGE_READY_PAYLOAD_SHAPE = s.object({});
