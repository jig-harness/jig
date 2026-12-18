/**
 * Throwaway copies of the hub parity record, for tests that break one part of
 * it and check that the verifier names what broke.
 */
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { type Case, parseCase } from "./cases.ts";
import { isInventory, type Workflow } from "./inventory.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
export const PARITY = join(REPO_ROOT, "design", "hub-parity");
const copies: string[] = [];

/** Delete every copy made so far; call it after each test. */
export function removeParityCopies(): void {
  for (const dir of copies.splice(0))
    rmSync(dir, { recursive: true, force: true });
}

/** A fresh empty directory that `removeParityCopies` deletes. */
export function tempParityDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  copies.push(dir);
  return dir;
}

/** A fresh copy of the parity record in a temporary directory. */
export function copyParity(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-parity-"));
  copies.push(dir);
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

/** Rewrite a copy's workflow inventory. */
export function editWorkflows(
  dir: string,
  edit: (list: Workflow[]) => Workflow[],
): void {
  const path = join(dir, "workflows.json");
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isInventory(record)) throw new Defect(`${path} is not an inventory`);
  record.workflows = edit(record.workflows);
  writeFileSync(path, JSON.stringify(record));
}

/** Rewrite one case in a copy. */
export function editCase(
  dir: string,
  id: string,
  edit: (c: Case) => void,
): void {
  const path = join(dir, "cases", `${id}.json`);
  const { case: c, problems } = parseCase(readFileSync(path, "utf8"));
  if (problems.length > 0) throw new Defect(`${path}: ${problems.join("; ")}`);
  edit(c);
  writeFileSync(path, JSON.stringify(c));
}
