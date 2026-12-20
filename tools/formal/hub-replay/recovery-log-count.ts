// Counts the entries of the recovery log itself, through its own connection to
// the log's file. The Hub's database also records how far it applied the log,
// but a decision committed there without an append would look the same.

import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Fixture } from "../../design/hub-storage-recovery-fixture.ts";
import { ReplayCaseError } from "./cases.ts";

export class RecoveryLogCount {
  private readonly db: Database;

  constructor(fixture: Fixture) {
    this.db = new Database(join(fixture.dir, "anchor.sqlite"), {
      readonly: true,
    });
  }

  entries(): number {
    const row = this.db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM recovery_entry")
      .get();
    if (!row) throw new ReplayCaseError("The recovery log cannot be counted");
    return Number(row.n);
  }

  close() {
    this.db.close();
  }
}
