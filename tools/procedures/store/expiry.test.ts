/**
 * Expiry boundaries: re-recorded text stays expired in earlier views, and
 * advancing the cutoff bumps the store revision even when no row is cleared.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  closeDatabase,
  openDatabase,
} from "../../../plugin/shared/records/db.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import { MIGRATIONS } from "./schema.ts";
import {
  AS_OF,
  bundle,
  checkReport,
  finding,
  openExample,
  put,
  reservation,
  scratch,
  seeded,
  settle,
  settlement,
  sha,
  study,
} from "./test-data.ts";

function bundleState(
  store: ReturnType<typeof openExample>,
  digest: string,
  asOf: string,
) {
  const facts = store.facts(parseMs(asOf));
  return {
    state: facts.bundles.find((item) => item.digest === digest)?.state ?? null,
    text: facts.text(facts.studies[0]?.id ?? "", digest),
  };
}

describe("expired text recorded again later", () => {
  const text = "input P";
  const digest = sha(text);

  it("stays expired in views before the later recording and is present from it onward", () => {
    const { store, studyId } = seeded();
    put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
    expect(store.expire(AS_OF, 0).ok).toBe(true);
    put(store, bundle(studyId, text, { at: "2027-01-05T00:00:00.000Z" }));

    expect(bundleState(store, digest, "2026-12-16T00:00:00.000Z")).toEqual({
      state: null,
      text: null,
    });
    for (const earlier of [
      "2026-12-16T00:30:00.000Z",
      "2026-12-31T00:00:00.000Z",
      "2027-01-04T23:59:59.999Z",
    ]) {
      expect(bundleState(store, digest, earlier)).toEqual({
        state: "expired",
        text: null,
      });
      const missing = store
        .model(parseMs(earlier))
        .missingEvidence.find((item) => item.digest === digest);
      expect(missing?.state).toBe("expired");
    }

    expect(bundleState(store, digest, "2027-01-05T00:00:00.000Z")).toEqual({
      state: "present",
      text,
    });
    expect(
      store
        .model(parseMs("2027-01-05T00:00:00.000Z"))
        .missingEvidence.find((item) => item.digest === digest),
    ).toBeUndefined();
    store.close();
  });

  it("keeps expired finding claims absent in earlier models after a later settlement shares the text", () => {
    const store = openExample();
    const { id: studyId } = put(store, study());
    const claim = "Shared claim text after expiry.";
    settle(
      store,
      settlement(studyId, "check", checkReport("D", [finding("A", { claim })])),
    );
    expect(store.expire(AS_OF, 0).ok).toBe(true);
    put(store, reservation(studyId, "check", { case: "E" }));
    put(
      store,
      settlement(
        studyId,
        "check",
        checkReport("E", [finding("A", { claim })]),
        { case: "E", finishedAt: "2027-01-05T00:00:00.000Z" },
      ),
    );

    const beforeRestore = store.model(AS_OF);
    expect(beforeRestore.findings[0]?.claim).toBeNull();
    expect(
      beforeRestore.missingEvidence.find((item) => item.digest === sha(claim))
        ?.state,
    ).toBe("expired");

    const afterRestore = store.model(parseMs("2027-01-05T00:00:00.000Z"));
    expect(afterRestore.findings[0]?.claim).toBe(claim);
    store.close();
  });

  it("is independent of arrival order after expiry", () => {
    const arrivals = [
      ["2027-01-05T00:00:00.000Z", "2027-01-10T00:00:00.000Z"],
      ["2027-01-10T00:00:00.000Z", "2027-01-05T00:00:00.000Z"],
    ];
    for (const order of arrivals) {
      const { store, studyId } = seeded();
      put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
      expect(store.expire(AS_OF, 0).ok).toBe(true);
      for (const at of order) put(store, bundle(studyId, text, { at }));
      expect(bundleState(store, digest, "2027-01-04T00:00:00.000Z")).toEqual({
        state: "expired",
        text: null,
      });
      expect(bundleState(store, digest, "2027-01-07T00:00:00.000Z")).toEqual({
        state: "present",
        text,
      });
      store.close();
    }

    // A stale record arriving after a post-cutoff one never makes the bytes
    // visible before the post-cutoff recording.
    const { store, studyId } = seeded();
    expect(store.expire(AS_OF, 0).ok).toBe(true);
    put(store, bundle(studyId, text, { at: "2027-01-05T00:00:00.000Z" }));
    put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
    expect(bundleState(store, digest, "2026-12-31T00:00:00.000Z")).toEqual({
      state: "expired",
      text: null,
    });
    expect(bundleState(store, digest, "2027-01-05T00:00:00.000Z")).toEqual({
      state: "present",
      text,
    });
    store.close();
  });

  it("keeps retained text present from its original first_at when expiry does not clear it", () => {
    const store = openExample();
    const { id: studyId } = put(store, study());
    put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
    put(store, bundle(studyId, text, { at: "2026-12-30T00:00:00.000Z" }));
    const expired = store.expire(AS_OF, 7);
    expect(expired.ok && expired.value.expiredBundles).toBe(0);
    expect(bundleState(store, digest, "2026-12-20T00:00:00.000Z")).toEqual({
      state: "present",
      text,
    });
    store.close();
  });

  it("keeps a damaged restored bundle expired in earlier views after repair", () => {
    const { store, studyId } = seeded();
    put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
    expect(store.expire(AS_OF, 0).ok).toBe(true);
    put(store, bundle(studyId, text, { at: "2027-01-05T00:00:00.000Z" }));
    const db = new Database(join(store.directory, "state.sqlite"));
    db.run("UPDATE bundles SET content = 'altered'");
    db.close();
    // Even repairing with a pre-cutoff replay keeps the post-cutoff live instant.
    expect(
      put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }))
        .created,
    ).toBe(true);
    expect(bundleState(store, digest, "2026-12-31T00:00:00.000Z")).toEqual({
      state: "expired",
      text: null,
    });
    expect(bundleState(store, digest, "2027-01-05T00:00:00.000Z")).toEqual({
      state: "present",
      text,
    });
    store.close();
  });

  it("migrates an existing v2 store cleanly without losing live or expired bundle states", () => {
    const home = scratch();
    const initial = openExample(home);
    const dbPath = join(initial.directory, "state.sqlite");
    const { id } = put(initial, study());
    initial.close();
    // Recreate the database at schema version 2 with one live and one expired row.
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(`${dbPath}${suffix}`, { force: true });
    const v2 = openDatabase({
      path: dbPath,
      migrations: MIGRATIONS.slice(0, 2),
    });
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;
    v2.value
      .query(
        "INSERT INTO store_meta (id, repository, revision, expired_through, expired_at) VALUES (1, ?, 2, ?, ?)",
      )
      .run(
        "example/app",
        "2026-12-20T00:00:00.000Z",
        "2026-12-20T00:00:00.000Z",
      );
    v2.value
      .query("INSERT INTO studies (id, sealed_at, body) VALUES (?, ?, ?)")
      .run(id, "2026-12-16T00:00:00.000Z", JSON.stringify(study()));
    const liveText = "live before migration";
    const expiredText = "expired before migration";
    v2.value
      .query(
        "INSERT INTO bundles (study, digest, at, first_at, size, content, expired_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        sha(liveText),
        "2026-12-25T00:00:00.000Z",
        "2026-12-16T00:30:00.000Z",
        Buffer.byteLength(liveText),
        liveText,
        null,
      );
    v2.value
      .query(
        "INSERT INTO bundles (study, digest, at, first_at, size, content, expired_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        sha(expiredText),
        "2026-12-16T00:30:00.000Z",
        "2026-12-16T00:30:00.000Z",
        Buffer.byteLength(expiredText),
        null,
        "2026-12-20T00:00:00.000Z",
      );
    closeDatabase(dbPath);

    const migrated = openExample(home);
    expect(
      bundleState(migrated, sha(liveText), "2026-12-18T00:00:00.000Z"),
    ).toEqual({ state: "present", text: liveText });
    expect(
      bundleState(migrated, sha(expiredText), "2026-12-18T00:00:00.000Z"),
    ).toEqual({ state: "expired", text: null });
    put(migrated, bundle(id, expiredText, { at: "2027-01-05T00:00:00.000Z" }));
    expect(
      bundleState(migrated, sha(expiredText), "2026-12-31T00:00:00.000Z"),
    ).toEqual({ state: "expired", text: null });
    expect(
      bundleState(migrated, sha(expiredText), "2027-01-05T00:00:00.000Z"),
    ).toEqual({ state: "present", text: expiredText });
    migrated.close();
  });
});

describe("expiry cutoff advances the store revision", () => {
  it("increments storeRevision when the cutoff moves forward even if zero bundles are cleared", () => {
    const store = openExample();
    const { id: studyId } = put(store, study());
    put(store, bundle(studyId, "fresh", { at: "2026-12-28T00:00:00.000Z" }));
    const before = store.model(AS_OF).storeRevision;

    // Cutoff 2026-12-23 clears nothing, but persists a new expired_through cutoff.
    const first = store.expire(AS_OF, 8);
    expect(first.ok && first.value.expiredBundles).toBe(0);
    const afterFirst = store.model(AS_OF).storeRevision;
    expect(afterFirst).toBe(before + 1);

    // Repeating with the same or an earlier cutoff changes nothing.
    const same = store.expire(AS_OF, 8);
    expect(same.ok && same.value.expiredBundles).toBe(0);
    expect(store.model(AS_OF).storeRevision).toBe(afterFirst);

    const earlier = store.expire(AS_OF, 9);
    expect(earlier.ok && earlier.value.expiredBundles).toBe(0);
    expect(store.model(AS_OF).storeRevision).toBe(afterFirst);

    // Advancing the cutoff further (2026-12-24) still clears 0, bumps revision once.
    const advanced = store.expire(AS_OF, 7);
    expect(advanced.ok && advanced.value.expiredBundles).toBe(0);
    expect(store.model(AS_OF).storeRevision).toBe(afterFirst + 1);

    // Clearing a bundle AND advancing the cutoff bumps revision once (not twice).
    const cleared = store.expire(AS_OF, 0);
    expect(cleared.ok && cleared.value.expiredBundles).toBe(1);
    expect(store.model(AS_OF).storeRevision).toBe(afterFirst + 2);
    store.close();
  });
});
