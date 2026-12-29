#!/usr/bin/env bun
/**
 * Replay the same recorded Lean and Quint cases through every layer that can
 * answer them and compare each step with the model:
 *
 * 1. the recorded Quint evidence is fresh;
 * 2. the independent contract cases pass the test-only contract subject;
 * 3. the cases replay through the contract subject and the real SQLite
 *    storage, four facets compared at every step (decision, state, durable,
 *    effects);
 * 4. each fault seeded in the model is caught by the model and by the storage
 *    with its guard broken, and each of the stand-in's own faults by the
 *    contract replay;
 * 5. formal/hub/replay-archive.json matches the coverage and the failing
 *    traces just made.
 *
 * The host-revocation stage also compares an enrolled host’s open effects
 * with Lean through revocation and administrator resolution. A pass means
 * test readiness only.
 *
 * Usage:
 *   bun tools/formal/check-hub-replay.ts [--json]
 *   bun tools/formal/check-hub-replay.ts --case <name> [--subject storage|contract|model] [--fault <id>]
 *   bun tools/formal/check-hub-replay.ts --write
 *
 * Exits 0 when every check passes, 1 when one fails, 2 on a usage error.
 */
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  ARCHIVE_PATH,
  archiveFile,
  archiveText,
} from "./hub-replay/archive.ts";
import { rootOf, runGate } from "./hub-replay/gate.ts";
import { formatReport } from "./hub-replay/report.ts";
import { ReplayCaseError } from "./hub-replay/cases.ts";
import { reproduce } from "./hub-replay/reproduce.ts";

const USAGE = `usage: check-hub-replay.ts [--json] | --case <name> [--subject storage|contract|model] [--fault <id>] | --write`;

/** Write the archive, only when everything it records passes. */
async function write(root: string): Promise<number> {
  const report = await runGate({ writing: true });
  if (!report.ok) {
    console.error(formatReport(report));
    return 1;
  }
  await Bun.write(archiveFile(root), archiveText(report.archive));
  console.log(`wrote ${ARCHIVE_PATH} (${report.faults.length} fault traces)`);
  return 0;
}

async function main(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: {
        json: { type: "boolean" },
        write: { type: "boolean" },
        case: { type: "string" },
        subject: { type: "string" },
        fault: { type: "string" },
      },
    },
    USAGE,
  );
  const root = rootOf();
  if (values.write) return write(root);
  if (values.case) {
    const { text, differs } = await reproduce(
      root,
      values.case,
      values.subject ?? "storage",
      values.fault,
    );
    console.log(text);
    return differs ? 1 : 0;
  }
  if (values.subject || values.fault)
    throw new ReplayCaseError(`--subject and --fault need --case\n${USAGE}`);
  const report = await runGate();
  console.log(
    values.json
      ? JSON.stringify(report, jsonReplacer, 2)
      : formatReport(report),
  );
  return report.ok ? 0 : 1;
}

/** The report without the bulky runs and the archive. */
function jsonReplacer(key: string, value: unknown): unknown {
  return ["run", "runs", "clean", "mutation", "archive"].includes(key)
    ? undefined
    : value;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
