// A fault in a recovery log and another one in its copy at once: whatever step
// a refusal names works to its end, and says so when it loses a row that can
// still be read.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../../../packages/hub/src/program/failure.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { noteChanged } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import { entry, evidenceOf, readHead } from "./sqlite-process.ts";

interface Pair {
  readonly log: string;
  readonly copy: string;
}

const beside = ["-wal", "-shm", "-note"];
const remove = (file: string, suffixes = ["", ...beside]) => {
  for (const suffix of suffixes) rmSync(file + suffix, { force: true });
};

/** Change a file past every trigger and foreign key, as damage does. */
const change =
  (...statements: readonly string[]) =>
  (file: string) => {
    {
      using db = new Database(file);
      db.run("PRAGMA foreign_keys=OFF");
      for (const table of ["recovery_entry", "authority_advance"])
        db.run(`DROP TRIGGER IF EXISTS ${table}_kept`);
      for (const statement of statements) db.run(statement);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    noteChanged(file);
  };

const lostEvidence = "DELETE FROM recovery_evidence";
const headSetBack =
  "UPDATE anchor_head SET digest=(SELECT prev_digest FROM recovery_entry WHERE recovery_entry.seq=anchor_head.seq),seq=seq-1";

const faults: Readonly<Record<string, (file: string) => void>> = {
  nothing: () => undefined,
  "lost evidence": change(lostEvidence),
  "damaged evidence": change("UPDATE recovery_evidence SET bytes=X'00'"),
  "lost a purge mark": change("DELETE FROM purge_marker"),
  "lost an authority advance": change("DELETE FROM authority_advance"),
  "lost its last entry": change(
    lostEvidence,
    headSetBack,
    "DELETE FROM recovery_entry WHERE seq>(SELECT seq FROM anchor_head)",
  ),
  "a head set back": change(lostEvidence, headSetBack),
  "lost its heads": change(lostEvidence, "DELETE FROM anchor_head"),
  "a count below zero": change("UPDATE log_home SET changes=-5"),
  "another format number": change("PRAGMA user_version=9"),
  "a note that does not fit": (file) =>
    writeFileSync(`${file}-note`, "changed by another program\n"),
  "nothing in it": (file) => {
    change()(file);
    truncateSync(file, 0);
    noteChanged(file);
  },
};

async function append(opId: string, log: string, copyPath?: string) {
  using open = openSqliteRecoveryLog(log, copyPath ? { copyPath } : {});
  const next = {
    ...entry(opId, await readHead(open)),
    evidence: evidenceOf(opId, new TextEncoder().encode(opId)),
  };
  expect(await open.append(next)).toMatchObject({ ok: true });
}

const situations: Readonly<Record<string, (pair: Pair) => Promise<void>>> = {
  "as new as its copy": async () => undefined,
  "one entry ahead of its copy": ({ log }) => append("third", log),
  "one entry behind its copy": async ({ log, copy }) => {
    change()(log);
    const older = readFileSync(log);
    await append("third", log, copy);
    remove(log, beside);
    writeFileSync(log, older);
    noteChanged(log);
  },
};

/** The rows of a file that can still be read. A payload without its entry says
 * nothing. */
function readable(file: string): Set<string> {
  const rows = new Set<string>();
  for (const table of [
    "recovery_entry",
    "recovery_evidence",
    "purge_marker",
    "authority_advance",
  ])
    try {
      using db = new Database(file, { readonly: true });
      for (const row of db.query(`SELECT * FROM ${table}`).values())
        rows.add(JSON.stringify([table, row]));
    } catch {
      // This table tells nothing any more.
    }
  return rows;
}

function refusal({ log, copy }: Pair): string | undefined {
  try {
    openSqliteRecoveryLog(log, { copyPath: copy })[Symbol.dispose]();
    return undefined;
  } catch (error) {
    if (!(error instanceof RecoveryLogFault)) throw error;
    return Refusal.log(error).message;
  }
}

/** Take the step that a refusal names. Gives the rows that it would lose without
 * a word. A new Hub is only named when the copy cannot become a log. */
async function follow(pair: Pair, says: string, written: Set<string>) {
  const { log, copy } = pair;
  const step = /main\.js (provision|rebuild-log)/.exec(says)?.[1];
  if (!step) {
    expect(says).toContain("set up a new Hub");
    remove(log);
    const rebuilt = rebuildSqliteRecoveryLog(log, copy, "hub");
    await expect(rebuilt).rejects.toBeInstanceOf(RecoveryLogFault);
    return { step, lost: [] };
  }
  const [source, replaced] = step === "provision" ? [log, copy] : [copy, log];
  const kept = readable(source);
  const lost = says.includes("holds is lost")
    ? []
    : [...readable(replaced)].filter(
        (row) => written.has(row) && !kept.has(row),
      );
  remove(replaced);
  if (step === "provision") createSqliteRecoveryCopy(log, copy);
  else
    expect(await rebuildSqliteRecoveryLog(log, copy, "hub")).toMatchObject({
      ok: true,
    });
  expect(refusal(pair)).toBeUndefined();
  return { step, lost };
}

test.each(Object.entries(situations))(
  "with a log %s, no two faults make a refusal name a step that loses a readable row without a word",
  async (_, arrange) => {
    const steps = new Set<string | undefined>();
    const wrong: string[] = [];
    for (const [inLog, harmLog] of Object.entries(faults))
      for (const [inCopy, harmCopy] of Object.entries(faults)) {
        const directory = mkdtempSync(join(tmpdir(), "jig-two-faults-"));
        const pair = {
          log: join(directory, "log.sqlite"),
          copy: join(directory, "copy.sqlite"),
        };
        try {
          createSqliteRecoveryLog(pair.log, "hub", ["work"]);
          for (const opId of ["first", "second"]) await append(opId, pair.log);
          change(
            "INSERT INTO purge_marker VALUES ('hub','gone',1,1)",
            "INSERT INTO authority_advance VALUES ('hub',2,1,1)",
          )(pair.log);
          createSqliteRecoveryCopy(pair.log, pair.copy);
          await arrange(pair);
          const written = readable(pair.log).union(readable(pair.copy));
          harmLog(pair.log);
          harmCopy(pair.copy);
          const says = refusal(pair);
          if (says === undefined) continue;
          const { step, lost } = await follow(pair, says, written);
          steps.add(step);
          if (lost.length > 0)
            wrong.push(`log: ${inLog}, copy: ${inCopy}, ${step} loses ${lost}`);
        } catch (error) {
          wrong.push(`log: ${inLog}, copy: ${inCopy}, ${error}`);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    expect(wrong).toEqual([]);
    expect(steps).toEqual(new Set(["provision", "rebuild-log", undefined]));
  },
  60_000,
);
