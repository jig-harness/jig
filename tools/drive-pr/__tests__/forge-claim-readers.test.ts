/**
 * What the readers of the takeover claim and the
 * merge-ready announcement accept and refuse, each with the reason a refusal
 * gives: every form the writers write or wrote before (the takeover claim
 * without the envelope, the announcement that only ends with its head
 * marker), every optional field present and absent, and each way a field can
 * break. The readers validate against the shape descriptions the Protocol's
 * schemas are generated from (`records/forge-claim-shapes.ts`); these cases
 * pin what each reader accepts and the reason each refusal gives.
 */
import { describe, expect, it } from "bun:test";
import {
  claimBody,
  readClaim,
} from "../../../packages/harness/src/shared/records/forge-claims.ts";
import {
  CLAIM_MARKER,
  renderClaim,
  TAKEOVER_CLAIM,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import {
  MERGE_READY,
  OPENER,
} from "../../../packages/harness/src/skills/drive-pr/lib/announce.ts";

const WRITER = { host: "sha256:0123456789abcdef" };
const AT = "2026-11-05T09:00:00.000Z";
const TARGET = { repo: "example/repo", number: 12 };

/** What a body reads as: `reads`, the reason it is refused, or `null` when it is no claim of the kind. */
function verdict(
  kind: typeof TAKEOVER_CLAIM,
  body: string,
  target: typeof TARGET | null = TARGET,
): string | null {
  const read = readClaim(kind, body, target);
  if (read === null) return null;
  return read.ok ? "reads" : read.failure.reason;
}

// ----------------------------------------------------------------- takeover

function takeoverBody(
  payload: Record<string, unknown>,
  key: string,
  generation: number | null,
): string {
  return claimBody(TAKEOVER_CLAIM, {
    key,
    ...(generation === null ? {} : { generation }),
    writer: WRITER,
    at: AT,
    payload,
    text: "a claim",
  });
}

/** A claim written before claims carried the envelope: its data block holds the claim alone. */
function legacyTakeover(data: string): string {
  return [
    CLAIM_MARKER,
    "**Drive claim** · `drive-pr-takeover-claim` · an older driver's claim.",
    "",
    "<!-- drive-pr-takeover-claim-data",
    data,
    "-->",
    "",
  ].join("\n");
}

const LEGACY = {
  actor: "wt-cccccccccccccccc",
  clone: "clone-c",
  generation: 4,
  at: "2026-10-01T12:00:00.000Z",
};
const NOT_A_CLAIM = "it does not read as a drive-takeover-claim claim";

describe("the takeover claim's reader", () => {
  it("reads the claim its writer writes, and one naming an empty actor and clone", () => {
    const body = renderClaim(
      { actor: "wt-bbbbbbbbbbbbbbbb", clone: "clone-b", generation: 4, at: AT },
      WRITER,
    );
    expect(verdict(TAKEOVER_CLAIM, body)).toBe("reads");
    expect(
      verdict(
        TAKEOVER_CLAIM,
        takeoverBody({ actor: "", clone: "", extra: 1 }, "takeover:4", 4),
      ),
    ).toBe("reads");
  });

  it("refuses a claim that names no actor and clone, each with its reason", () => {
    for (const payload of [
      { actor: "a" },
      { clone: "c" },
      { actor: 5, clone: "c" },
      { actor: "a", clone: null },
    ])
      expect(
        verdict(TAKEOVER_CLAIM, takeoverBody(payload, "takeover:4", 4)),
      ).toBe("it names no actor and clone");
  });

  it("refuses a claim whose key is not its generation's, or that names no generation", () => {
    const payload = { actor: "a", clone: "c" };
    expect(
      verdict(TAKEOVER_CLAIM, takeoverBody(payload, "takeover:4", 3)),
    ).toBe("its key takeover:4 is not its generation's");
    expect(
      verdict(TAKEOVER_CLAIM, takeoverBody(payload, "takeover:4", null)),
    ).toBe("its key takeover:4 is not its generation's");
  });

  it("reads a claim written before the envelope, and refuses one whose fields do not read", () => {
    expect(
      verdict(TAKEOVER_CLAIM, legacyTakeover(JSON.stringify(LEGACY))),
    ).toBe("reads");
    expect(
      verdict(
        TAKEOVER_CLAIM,
        legacyTakeover(JSON.stringify({ ...LEGACY, generation: 0, more: 1 })),
      ),
    ).toBe("reads");
    for (const broken of [
      { ...LEGACY, at: undefined },
      { ...LEGACY, at: 5 },
      { ...LEGACY, generation: -1 },
      { ...LEGACY, generation: 1.5 },
      { ...LEGACY, generation: "4" },
      { ...LEGACY, actor: 5 },
      { ...LEGACY, clone: undefined },
    ])
      expect(
        verdict(TAKEOVER_CLAIM, legacyTakeover(JSON.stringify(broken))),
      ).toBe(NOT_A_CLAIM);
    expect(verdict(TAKEOVER_CLAIM, legacyTakeover("[1]"))).toBe(NOT_A_CLAIM);
    expect(verdict(TAKEOVER_CLAIM, legacyTakeover("{"))).toBe(
      "its record is not JSON",
    );
  });
});

// -------------------------------------------------------------- merge-ready

describe("the merge-ready announcement's reader", () => {
  const head = "0123456789abcdef0123456789abcdef01234567";
  it("reads an announcement whatever its payload holds", () => {
    for (const payload of [{}, { note: "a field it does not know" }])
      expect(
        verdict(
          MERGE_READY,
          claimBody(MERGE_READY, {
            key: `merge-ready:${head}`,
            writer: WRITER,
            payload,
            text: `done\n\n<!-- drive-pr-merge-ready: ${head} -->`,
          }),
        ),
      ).toBe("reads");
  });

  it("reads an announcement that only ends with its head marker", () => {
    expect(
      verdict(
        MERGE_READY,
        `${OPENER}\n\nThe review drive converged.\n\n<!-- drive-pr-merge-ready: ${head} -->`,
      ),
    ).toBe("reads");
    expect(verdict(MERGE_READY, `${OPENER}\n\nNo marker.`)).toBe(
      "it ends with no head marker",
    );
  });
});
