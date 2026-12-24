/** Shared fixtures for the hub parity tests: copies of the parity record and a minimal plugin tree. */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { type Case, loadCases } from "./cases.ts";
import type { Workflow } from "./inventory.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
export const PARITY = join(REPO_ROOT, "design", "hub-parity");

/** Fixtures that own their temporary trees, so each test file cleans up its own. */
export interface Fixtures {
  copyParity(): string;
  editWorkflows(dir: string, edit: (list: Workflow[]) => Workflow[]): void;
  editCase(dir: string, id: string, edit: (c: Case) => void): void;
  caseOf(id: string): Case;
  treeListing(commands: string[]): string;
  cleanup(): void;
}

export function fixtures(): Fixtures {
  const temps: string[] = [];

  function copyParity(): string {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-parity-"));
    temps.push(dir);
    cpSync(PARITY, dir, { recursive: true });
    return dir;
  }

  function editWorkflows(
    dir: string,
    edit: (list: Workflow[]) => Workflow[],
  ): void {
    const path = join(dir, "workflows.json");
    const record: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(record) || !Array.isArray(record.workflows))
      throw new Error(`${path} is not a workflow inventory`);
    const workflows = edit(record.workflows as Workflow[]);
    writeFileSync(path, JSON.stringify({ ...record, workflows }));
  }

  function editCase(dir: string, id: string, edit: (c: Case) => void): void {
    const loaded = loadCases(join(dir, "cases")).get(id);
    if (!loaded) throw new Error(`no case ${id}`);
    edit(loaded.case);
    writeFileSync(
      join(dir, "cases", `${id}.json`),
      JSON.stringify(loaded.case),
    );
  }

  function caseOf(id: string): Case {
    const loaded = loadCases(join(PARITY, "cases")).get(id);
    if (!loaded) throw new Error(`no case ${id}`);
    return loaded.case;
  }

  /** A tree whose `jig` (its harness source) lists only these commands. It has this repository's skills, agents and hooks, and it carries a copy of the workflow catalog, and the parity folder is this repository's (`PARITY`). */
  function treeListing(commands: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "jig-hub-parity-tree-"));
    temps.push(root);
    mkdirSync(join(root, "design", "hub-protocol"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "design", "hub-protocol", "catalog.md"),
      join(root, "design", "hub-protocol", "catalog.md"),
    );
    mkdirSync(join(root, "plugin"));
    for (const part of ["skills", "agents", "hooks"])
      symlinkSync(join(REPO_ROOT, "plugin", part), join(root, "plugin", part));
    mkdirSync(join(root, "packages", "harness", "src"), { recursive: true });
    const listed = commands
      .map((c) => `  ${c.padEnd(12)}A command.`)
      .join("\n");
    writeFileSync(
      join(root, "packages", "harness", "src", "main.ts"),
      `const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  console.log(${JSON.stringify(`Usage: jig COMMAND\n\n${listed}\n`)});
  process.exit(0);
}
if (rest[0] === "--help") { console.log("Help."); process.exit(0); }
process.exit(2);
`,
    );
    return root;
  }

  function cleanup(): void {
    for (const dir of temps.splice(0))
      rmSync(dir, { recursive: true, force: true });
  }

  return { copyParity, editWorkflows, editCase, caseOf, treeListing, cleanup };
}
