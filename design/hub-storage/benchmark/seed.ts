// Provisioning and seeding of one run: the real schema, the partitions of the
// Team profile, then the grants and observations through the real operations.
import { Database } from "bun:sqlite";
import { migrateHub } from "../../../packages/hub/src/storage/schema.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { grantHost, grantViewer } from "./grants.ts";
import type { Raw } from "./layouts.ts";
import { maintainSource, seedEdges } from "./project.ts";
import { instance, sqliteRaw, type Store } from "./store.ts";
import {
  allItems,
  observationOf,
  profile,
  pullPartition,
  repoPartitions,
  trackerPartition,
  viewerScope,
} from "./workload.ts";

const heads: [string, string][] = [
  ["directory", "directory"],
  ["work", "work"],
  [trackerPartition, "tracker"],
  ...repoPartitions().map((p): [string, string] => [p, "repo"]),
];

/** Roots and partition heads, on an engine whose schema is already in place. */
export function provisionRows(raw: Raw) {
  raw.run("INSERT INTO instance_root VALUES (1,?,?,?,0)", [
    instance.instanceId,
    instance.generation,
    instance.manifestDigest,
  ]);
  for (const [p, kind] of heads)
    raw.run("INSERT INTO partition_head VALUES (?,?,0,NULL,NULL)", [p, kind]);
}

/** A provisioned SQLite file at the current schema version. */
export function provisionSqlite(path: string) {
  const db = new Database(path, { create: true });
  try {
    migrateHub(db);
    provisionRows(sqliteRaw(db));
    // Ten processes connect at once; switching the journal mode here spares them
    // a race for the exclusive lock that the switch needs.
    db.exec("PRAGMA journal_mode=WAL");
  } finally {
    db.close();
  }
}

/** Grants for the ten viewers and fifty hosts, then every item's first
 * observation applied and confirmed. Returns the work head. */
export function seed(store: Store): number {
  store.transaction(false, seedEdges);
  for (let v = 0; v < profile.viewers; v++)
    grantViewer(store, v, 1, viewerScope(v));
  for (let h = 0; h < profile.hosts; h++) grantHost(store, h);
  for (const item of allItems()) {
    const obs = observationOf(item);
    const partition =
      item.kind === "issue" ? trackerPartition : pullPartition(item.n);
    store.act(undefined, (ops) => ops.recordSourceObservation(obs as never));
    const pos = store.ops.nextSourceInvalidation(partition);
    if (!pos) throw new Defect("seed invalidation missing");
    store.act(maintainSource(store.layout, pos.partition, pos.target), (ops) =>
      ops.applySourceInvalidation(pos),
    );
    store.act(undefined, (ops) =>
      ops.confirmSourceInvalidation(pos, Date.now()),
    );
  }
  return store.head();
}
