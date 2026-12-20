import { expect } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HubModelIndex } from "./index-types.ts";

export const REPO = join(import.meta.dir, "..", "..", "..");

/** The files the index checks read, copied into a scratch repository root so a
    test can break one thing at a time without touching the checkout. */
export function scratchRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-models-"));
  const copy = (path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(REPO, path), join(root, path), { recursive: true });
  };
  for (const path of [
    "formal/hub",
    "formal/quint/hub",
    "design/hub-protocol/catalog.md",
    "design/hub-protocol/catalog-identity-and-sources.md",
    "design/hub-protocol/catalog-host-and-worker.md",
    "design/hub-protocol/catalog-effects-and-extensions.md",
    "design/hub-protocol/verification-matrix.md",
    "design/hub-protocol/schemas/registry.json",
    "design/hub-verification.md",
  ])
    copy(path);
  // The checks look for the adapter and the tests a ready replay names.
  for (const { replay } of readIndex(root).rules)
    for (const path of [replay.adapter, ...(replay.tests ?? [])])
      if (path) copy(path);
  return root;
}

export type Draft<T> = { -readonly [K in keyof T]: Draft<T[K]> };

export function readIndex(root: string): Draft<HubModelIndex> {
  return JSON.parse(readFileSync(join(root, "formal/hub/index.json"), "utf8"));
}

export function ruleOf(
  index: Draft<HubModelIndex>,
  id: string,
): Draft<HubModelIndex>["rules"][number] {
  const rule = index.rules.find((r) => r.id === id);
  expect(rule, `no rule ${id}`).toBeDefined();
  return rule as NonNullable<typeof rule>;
}

export function opOf(
  index: Draft<HubModelIndex>,
  id: string,
): Draft<HubModelIndex>["operations"][number] {
  const op = index.operations.find((o) => o.id === id);
  expect(op, `no operation ${id}`).toBeDefined();
  return op as NonNullable<typeof op>;
}

export function transitionOf(
  rule: Draft<HubModelIndex>["rules"][number],
  action: string,
): Draft<HubModelIndex>["rules"][number]["transitions"][number] {
  const transition = rule.transitions.find((t) => t.action === action);
  expect(transition, `no transition ${action}`).toBeDefined();
  return transition as NonNullable<typeof transition>;
}

export function writeIndexFile(root: string, index: unknown): void {
  writeFileSync(
    join(root, "formal/hub/index.json"),
    `${JSON.stringify(index, null, 2)}\n`,
  );
}

/** Edit the index in the scratch root. */
export function editIndex(
  root: string,
  edit: (index: Draft<HubModelIndex>) => void,
): void {
  const index = readIndex(root);
  edit(index);
  writeIndexFile(root, index);
}

export function editFile(
  root: string,
  path: string,
  edit: (text: string) => string,
): void {
  const full = join(root, path);
  writeFileSync(full, edit(readFileSync(full, "utf8")));
}
