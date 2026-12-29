// Scope: the claims that a test of the kept facts reads back, and two issues
// that it claims.
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { grant, ownerEnrollment } from "./hub-storage-fixture.ts";
import { strict as assert } from "node:assert";
import { isRecord } from "../../lib/record.ts";
import { type Delivery, NOON } from "./hub-measurement-fixture.ts";
import { listedValuesOf } from "../../packages/hub/src/core/listed-values.ts";
import type {
  ClaimRules,
  EpicTest,
} from "../../packages/hub/src/storage/claim-item.ts";

/** A configuration that lists what these tests claim with. */
export const LISTING = {
  issue_tracker: {
    types: { bug: ["bug"], feature: ["feature"] },
    facets: { priority: { store: "label", labels: { urgent: "priority:p1" } } },
  },
  work_batch: { sizes: ["s", "m", "l"] },
  do_item: {
    agents: {
      codearea_areas: Object.fromEntries(
        ["hub", "store", ...Array.from({ length: 10 }, (_, n) => `a${n}`)].map(
          (area) => [`area:${area}`, area],
        ),
      ),
    },
  },
};

/** What the Hub knows of every repository. Without a configuration, nothing. */
export const rulesOf = (
  config?: object,
  isEpic: EpicTest = () => undefined,
): ClaimRules => ({
  isEpic,
  listedValues: () => config && listedValuesOf(config),
});

export const rows = (f: Fixture, family: string) =>
  f.db
    .query<
      { entity: string; revision: number; binding: string; body: string },
      [string]
    >(
      "SELECT entity,revision,binding,body FROM event_record WHERE family=? ORDER BY entity,revision",
    )
    .all(family)
    .map((row) => {
      const body: unknown = JSON.parse(row.body);
      assert(isRecord(body), "expected a kept row to hold an object");
      return { ...row, revision: Number(row.revision), body };
    });

/** The work whose claims are kept, in order. */
export const claimed = (f: Fixture) =>
  rows(f, "claim-facts").map(({ entity }) => entity);

/** An issue of the tracker's team, in the repository of `work`. */
export const issueOf = (
  work: Delivery,
  id: string,
  leaseId: string,
): Delivery => ({
  ...work,
  workId: `issue:tracker:team:${id}`,
  issue: { ...work.issue, target: `["team","${id}"]` },
  leaseId: leaseId.repeat(32),
});

export const FOREVER = NOON * 2;

/** One enrolled host, whose hello the Hub accepts. */
export function enrolledFixture() {
  const f = recoveryFixture();
  ownerEnrollment(f.db, {
    ...grant,
    subject: runner.hostId,
    expiresAtMs: FOREVER,
  });
  f.db.run(
    `INSERT INTO credential(p,credential_id,subject,secret_hash,kind,scope_body,expires_ms)
      VALUES ('directory',?,?,'fixture','host',?,?)`,
    [
      runner.hostId,
      runner.hostId,
      JSON.stringify({
        version: 1,
        generation: 1,
        publicKey: "fixture",
        keyFingerprint: "fixture",
      }),
      FOREVER,
    ],
  );
  f.db.run(
    "INSERT INTO incarnation_history(p,host_id,boot) VALUES ('directory',?,?)",
    [runner.hostId, runner.boot],
  );
  return f;
}
