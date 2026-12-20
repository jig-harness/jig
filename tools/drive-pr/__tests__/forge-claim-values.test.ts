/**
 * The forge claims' tables (`records/forge-claim-values.ts`) hold what their
 * shapes (`records/forge-claim-shapes.ts`) check and their writers write:
 * each field the table lists for a claim is a field of its shape, carried
 * always exactly where the shape requires it, and each writer writes only
 * the fields the table lists, every field it says is always carried among
 * them.
 */
import { describe, expect, it } from "bun:test";
import { readEnvelope } from "../../../plugin/shared/records/envelope.ts";
import {
  FORGE_CLAIM_FIELDS,
  TAKEOVER_CLAIM_FIELDS,
} from "../../../plugin/shared/records/forge-claim-values.ts";
import { TAKEOVER_PAYLOAD_FIELDS } from "../../../plugin/shared/records/forge-claim-shapes.ts";
import {
  type ClaimDraft,
  claimBody,
} from "../../../packages/harness/src/shared/records/forge-claims.ts";
import { markerText } from "../../../plugin/shared/records/envelope.ts";
import { RECORD_KINDS } from "../../../plugin/shared/records/registry.ts";
import type { Shape } from "../../../plugin/shared/shapes.ts";
import {
  renderClaim,
  TAKEOVER_CLAIM,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import {
  announcementDraft,
  MERGE_READY,
} from "../../../packages/harness/src/skills/drive-pr/lib/announce.ts";

const WRITER = { host: "sha256:0123456789abcdef" };
const AT = "2026-11-05T09:00:00.000Z";

const optional = (shape: Shape) => shape.optional === true;

/** The envelope's own fields, which a table lists only where the claim's key repeats one. */
const ENVELOPE_FIELDS_LISTED = ["generation"];

describe("the forge claims' tables", () => {
  it("list a claim's fields for each registry kind, and only those", () => {
    for (const name of Object.keys(FORGE_CLAIM_FIELDS)) {
      const kind = RECORD_KINDS.find((k) => k.name === name);
      expect(kind?.medium).toBe("forge");
      expect(kind?.key).toBeDefined();
    }
  });

  it("list every field of the takeover claim's shape, each always carried", () => {
    const listed = Object.keys(TAKEOVER_CLAIM_FIELDS).filter(
      (f) => !ENVELOPE_FIELDS_LISTED.includes(f),
    );
    expect(listed).toEqual(Object.keys(TAKEOVER_PAYLOAD_FIELDS));
    for (const [name, shape] of Object.entries(TAKEOVER_PAYLOAD_FIELDS))
      expect([name, optional(shape)]).toEqual([
        name,
        TAKEOVER_CLAIM_FIELDS[name as keyof typeof TAKEOVER_PAYLOAD_FIELDS]
          .carried !== "always",
      ]);
  });
});

/** A claim's record as its writer writes it, envelope and payload together. */
function written(kind: typeof MERGE_READY, draft: ClaimDraft) {
  const data = markerText(claimBody(kind, draft), kind.data.slice(5));
  if (!data.ok) throw new Error(data.failure.reason);
  const read = readEnvelope(JSON.parse(data.value), kind.name);
  if (!read.ok) throw new Error(read.failure.reason);
  return { ...read.value.payload, ...read.value.envelope };
}

const ENVELOPE = ["kind", "v", "key", "writer", "at", "generation"];

describe("the forge claims' writers", () => {
  it("write only the takeover claim's listed fields, all of them", () => {
    const body = renderClaim(
      {
        actor: "wt-bbbbbbbbbbbbbbbb",
        clone: "clone-b",
        generation: 4,
        at: AT,
        beatSeconds: 180,
      },
      WRITER,
    );
    const data = markerText(body, "drive-pr-takeover-claim-data");
    if (!data.ok) throw new Error(data.failure.reason);
    const read = readEnvelope(JSON.parse(data.value), TAKEOVER_CLAIM.name);
    if (!read.ok) throw new Error(read.failure.reason);
    const own = [
      ...Object.keys(read.value.payload),
      ...(read.value.envelope.generation === undefined ? [] : ["generation"]),
    ];
    expect(own.sort()).toEqual(Object.keys(TAKEOVER_CLAIM_FIELDS).sort());
  });

  it("write a merge-ready announcement with no field beside the envelope", () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    const json = written(
      MERGE_READY,
      announcementDraft(
        head,
        `done\n\n<!-- drive-pr-merge-ready: ${head} -->`,
        WRITER,
      ),
    );
    expect(Object.keys(json).filter((f) => !ENVELOPE.includes(f))).toEqual([]);
    expect(Object.keys(FORGE_CLAIM_FIELDS["drive-merge-ready"])).toEqual([]);
  });
});
