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
 * 4. each seeded fault is caught by the model, the contract stand-in or a
 *    broken storage guard;
 * 5. formal/hub/replay-archive.json matches the failing traces just made.
 *
 * A pass means test readiness only: no Hub request handler exists yet.
 *
 * Usage:
 *   bun tools/formal/check-hub-replay.ts [--root <dir>] [--json]
 *   bun tools/formal/check-hub-replay.ts --case <name> [--subject storage|contract|model] [--fault <id>]
 *   bun tools/formal/check-hub-replay.ts --write
 *
 * Exits 0 when every check passes, 1 when one fails, 2 on a usage error.
 */
import { resolve } from "node:path";
import * as storageModule from "../../packages/hub/src/storage/index.ts";
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  ARCHIVE_PATH,
  archiveFile,
  archiveText,
  buildArchive,
} from "./hub-replay/archive.ts";
import { loadReplayCases } from "./hub-replay/cases.ts";
import { contractSubject } from "./hub-replay/contract-subject.ts";
import {
  contractFaults,
  modelFaults,
  storageFaults,
} from "./hub-replay/faults.ts";
import { rootOf, runGate } from "./hub-replay/gate.ts";
import { formatReport } from "./hub-replay/report.ts";
import { reproduce } from "./hub-replay/reproduce.ts";
import { storageSubject } from "./hub-replay/storage-subject.ts";

const USAGE = `usage: check-hub-replay.ts [--root <dir>] [--json] | --case <name> [--subject storage|contract|model] [--fault <id>] | --write`;

async function write(root: string): Promise<number> {
  const cases = await loadReplayCases(root);
  const faults = [
    ...modelFaults(cases),
    ...(await contractFaults(cases, contractSubject(root))),
    ...(await storageFaults(root, cases, storageSubject(storageModule))),
  ];
  const missed = faults.filter((f) => !f.caught);
  if (missed.length > 0) {
    for (const f of missed)
      console.error(`fault ${f.fault} (${f.layer}) not caught: ${f.reason}`);
    return 1;
  }
  await Bun.write(archiveFile(root), archiveText(buildArchive(cases, faults)));
  console.log(`wrote ${ARCHIVE_PATH} (${faults.length} fault traces)`);
  return 0;
}

async function main(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: {
        root: { type: "string" },
        json: { type: "boolean" },
        write: { type: "boolean" },
        case: { type: "string" },
        subject: { type: "string" },
        fault: { type: "string" },
      },
    },
    USAGE,
  );
  const root = values.root ? resolve(values.root) : rootOf();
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
    throw new Error(`--subject and --fault need --case\n${USAGE}`);
  const report = await runGate({ root });
  console.log(
    values.json
      ? JSON.stringify(report, jsonReplacer, 2)
      : formatReport(report),
  );
  return report.ok ? 0 : 1;
}

/** The report without the bulky runs: coverage, fault locations and stages. */
function jsonReplacer(key: string, value: unknown): unknown {
  return key === "run" || key === "clean" || key === "mutation"
    ? undefined
    : value;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
