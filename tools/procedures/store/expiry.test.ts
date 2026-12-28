/**
 * Expiry boundaries: re-recorded text stays expired in earlier views, and
 * advancing the cutoff bumps the store revision even when no row is cleared.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import {
  closeDatabase,
  openDatabase,
  openReader,
  openReadOnly,
  schemaVersion,
} from "../../../plugin/shared/records/db.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import { loadFacts } from "./facts.ts";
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
    db.run("UPDATE bundle_contents SET content = 'altered'");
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
});

interface SeedBundle {
  text: string;
  at: string;
  firstAt: string;
  expired?: boolean;
}

function seedV2Store(
  expiredThrough: string | null,
  rows: readonly SeedBundle[],
): { home: string; dbPath: string; studyId: string } {
  const home = scratch();
  const initial = openExample(home);
  const dbPath = join(initial.directory, "state.sqlite");
  const { id: studyId } = put(initial, study());
  initial.close();
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${dbPath}${suffix}`, { force: true });
  const v2 = openDatabase({
    path: dbPath,
    migrations: MIGRATIONS.slice(0, 2),
  });
  expect(v2.ok).toBe(true);
  if (!v2.ok) throw new Defect(v2.failure.reason);
  v2.value
    .query(
      "INSERT INTO store_meta (id, repository, revision, expired_through, expired_at) VALUES (1, ?, 2, ?, ?)",
    )
    .run("example/app", expiredThrough, expiredThrough);
  v2.value
    .query("INSERT INTO studies (id, sealed_at, body) VALUES (?, ?, ?)")
    .run(studyId, "2026-12-16T00:00:00.000Z", JSON.stringify(study()));
  for (const row of rows) {
    v2.value
      .query(
        "INSERT INTO bundles (study, digest, at, first_at, size, content, expired_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        studyId,
        sha(row.text),
        row.at,
        row.firstAt,
        Buffer.byteLength(row.text),
        row.expired === true ? null : row.text,
        row.expired === true ? (expiredThrough ?? row.at) : null,
      );
  }
  closeDatabase(dbPath);
  return { home, dbPath, studyId };
}

function dbBundleState(
  db: Database,
  studyId: string,
  digest: string,
  asOf: string,
) {
  const facts = loadFacts(db, parseMs(asOf));
  return {
    state: facts.bundles.find((item) => item.digest === digest)?.state ?? null,
    text: facts.text(studyId, digest),
  };
}

describe("v2 to v3 migration and mixed-version access", () => {
  it("conservatively backfills v2 rows whose first_at precedes expiry and keeps unambiguous live rows", () => {
    const restoredText = "expired then restored before migration";
    const postCutoffText = "first recorded after expiry before migration";
    const expiredText = "expired before migration";
    const staleContentText = "stale content at cutoff";
    const { home, studyId } = seedV2Store("2026-12-20T00:00:00.000Z", [
      {
        text: restoredText,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-25T00:00:00.000Z",
      },
      {
        text: postCutoffText,
        firstAt: "2026-12-21T00:00:00.000Z",
        at: "2026-12-28T00:00:00.000Z",
      },
      {
        text: expiredText,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-16T00:30:00.000Z",
        expired: true,
      },
      {
        text: staleContentText,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-19T00:00:00.000Z",
      },
    ]);

    const migrated = openExample(home);
    // Ambiguous/restored row (first_at <= expired_through < at): expired before `at`, present from `at`.
    for (const earlier of [
      "2026-12-18T00:00:00.000Z",
      "2026-12-20T00:00:00.000Z",
      "2026-12-24T23:59:59.999Z",
    ])
      expect(bundleState(migrated, sha(restoredText), earlier)).toEqual({
        state: "expired",
        text: null,
      });
    expect(
      bundleState(migrated, sha(restoredText), "2026-12-25T00:00:00.000Z"),
    ).toEqual({ state: "present", text: restoredText });

    // Unambiguous post-cutoff row (first_at > expired_through): present from `first_at`.
    expect(
      bundleState(migrated, sha(postCutoffText), "2026-12-22T00:00:00.000Z"),
    ).toEqual({ state: "present", text: postCutoffText });

    // Expired row remains expired until a post-cutoff recording arrives.
    expect(
      bundleState(migrated, sha(expiredText), "2026-12-18T00:00:00.000Z"),
    ).toEqual({ state: "expired", text: null });
    put(
      migrated,
      bundle(studyId, expiredText, { at: "2027-01-05T00:00:00.000Z" }),
    );
    expect(
      bundleState(migrated, sha(expiredText), "2026-12-31T00:00:00.000Z"),
    ).toEqual({ state: "expired", text: null });
    expect(
      bundleState(migrated, sha(expiredText), "2027-01-05T00:00:00.000Z"),
    ).toEqual({ state: "present", text: expiredText });

    // Degenerate row with non-null content at or before expired_through fails closed as expired.
    expect(
      bundleState(migrated, sha(staleContentText), "2026-12-25T00:00:00.000Z"),
    ).toEqual({ state: "expired", text: null });
    migrated.close();
  });

  it("keeps live v2 rows present from first_at when expiry never ran", () => {
    const liveText = "never expired before migration";
    const { home } = seedV2Store(null, [
      {
        text: liveText,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-25T00:00:00.000Z",
      },
    ]);
    const migrated = openExample(home);
    expect(
      bundleState(migrated, sha(liveText), "2026-12-18T00:00:00.000Z"),
    ).toEqual({ state: "present", text: liveText });
    migrated.close();
  });

  it("refuses v2 readers and writers once a store migrates to v3", () => {
    const { home, dbPath } = seedV2Store(null, []);
    const migrated = openExample(home);
    migrated.close();

    const v2Spec = { path: dbPath, migrations: MIGRATIONS.slice(0, 2) };
    for (const opened of [
      openDatabase(v2Spec),
      openReader(v2Spec),
      openReadOnly(v2Spec),
    ]) {
      expect(opened.ok).toBe(false);
      if (!opened.ok) {
        expect(opened.failure.code).toBe("newer-schema");
        expect(opened.failure.reason).toContain("reader of version 3 or later");
      }
    }
    closeDatabase(dbPath);
  });

  it("fences a v2 connection that was already open when another connection migrated", () => {
    const text = "expired bytes held by a v2 writer";
    const { home, dbPath } = seedV2Store("2026-12-20T00:00:00.000Z", [
      {
        text,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-16T00:30:00.000Z",
        expired: true,
      },
    ]);
    using legacy = new Database(dbPath);
    const read = legacy.query("SELECT content FROM bundles");
    const restore = legacy.query(
      "UPDATE bundles SET content = ?, at = ?, expired_at = NULL",
    );
    expect(read.get()).toEqual({ content: null });

    const migrated = openExample(home);
    expect(() => restore.run(text, "2027-01-05T00:00:00.000Z")).toThrow(
      "no such table: bundles",
    );
    expect(() => read.get()).toThrow("no such table: bundles");
    expect(
      bundleState(migrated, sha(text), "2027-01-05T00:00:00.000Z"),
    ).toEqual({
      state: "expired",
      text: null,
    });
    migrated.close();
  });

  it("reads an unmigrated v2 store through openReader without migrating it and applies the conservative policy", () => {
    const restoredText = "restored before v3 reader";
    const postCutoffText = "post-cutoff before v3 reader";
    const { dbPath, studyId } = seedV2Store("2026-12-20T00:00:00.000Z", [
      {
        text: restoredText,
        firstAt: "2026-12-16T00:30:00.000Z",
        at: "2026-12-25T00:00:00.000Z",
      },
      {
        text: postCutoffText,
        firstAt: "2026-12-21T00:00:00.000Z",
        at: "2026-12-28T00:00:00.000Z",
      },
    ]);

    const reader = openReader({ path: dbPath, migrations: MIGRATIONS });
    expect(reader.ok).toBe(true);
    if (!reader.ok) return;
    expect(schemaVersion(dbPath)).toBe(2);
    expect(
      dbBundleState(
        reader.value,
        studyId,
        sha(restoredText),
        "2026-12-18T00:00:00.000Z",
      ),
    ).toEqual({ state: "expired", text: null });
    expect(
      dbBundleState(
        reader.value,
        studyId,
        sha(restoredText),
        "2026-12-25T00:00:00.000Z",
      ),
    ).toEqual({ state: "present", text: restoredText });
    expect(
      dbBundleState(
        reader.value,
        studyId,
        sha(postCutoffText),
        "2026-12-22T00:00:00.000Z",
      ),
    ).toEqual({ state: "present", text: postCutoffText });
    closeDatabase(dbPath);

    // The v2 owner can still open the unmigrated database.
    const v2Owner = openDatabase({
      path: dbPath,
      migrations: MIGRATIONS.slice(0, 2),
    });
    expect(v2Owner.ok).toBe(true);
    closeDatabase(dbPath);
  });

  it("treats a v3 bundle with null content_first_at as expired rather than falling back to first_at", () => {
    const { store, studyId } = seeded();
    const text = "missing availability timestamp";
    const digest = sha(text);
    put(store, bundle(studyId, text, { at: "2026-12-16T00:30:00.000Z" }));
    const db = new Database(join(store.directory, "state.sqlite"));
    db.run("UPDATE bundle_contents SET content_first_at = NULL");
    db.close();
    expect(bundleState(store, digest, "2026-12-25T00:00:00.000Z")).toEqual({
      state: "expired",
      text: null,
    });
    store.close();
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
