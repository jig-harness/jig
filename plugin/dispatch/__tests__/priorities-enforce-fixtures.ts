/**
 * Shared setup for the suites that check the host's `priorities.enforce`
 * opt-in: a scratch checkout whose `origin/main` holds a record with one
 * objective per class, the host around it, one tick's ranking over the fixture
 * pickups, and the classification helper the suites read lanes from.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../../shared/priorities/classify.ts";
import { PRIORITIES_FILE } from "../../shared/priorities/record.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import { dump } from "../../shared/yaml.ts";
import {
  type input,
  labelRecord,
} from "../../shared/__tests__/priorities-fixtures.ts";
import type { ItemClass } from "../lib/allocation-store.ts";
import {
  preparePriorities,
  type PrioritiesReport,
  rankPriorities,
} from "../lib/tick-priorities.ts";
import type { RepoReport } from "../lib/types.ts";
import { git, scratchDir } from "./git-fixtures.ts";
import { PICKUPS, pickup, wanted } from "./priorities-pickup-fixtures.ts";
import { report } from "./line-fixtures.ts";

export const SLUG = "example-org/web";
export const NOW = Date.parse("2026-11-18T08:00:00Z");

const dirs: string[] = [];

/** Removes every scratch directory the suites' helpers made. */
export function cleanupScratch(): void {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
}

function scratch(): string {
  return scratchDir("jig-priorities-enforce-", dirs);
}

/** A checkout whose `origin/main` holds a record with one objective per class, each selecting a label. */
export function checkout(): string {
  const dir = scratch();
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, ".config"));
  writeFileSync(join(dir, PRIORITIES_FILE), dump(labelRecord(SLUG)));
  git(dir, "add", PRIORITIES_FILE);
  git(dir, "commit", "-q", "-m", "record");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

export interface Host {
  repo: string;
  home: string;
  state: string;
}

export function host(): Host {
  const home = scratch();
  mkdirSync(join(home, ".jig"), { recursive: true });
  return { repo: checkout(), home, state: scratch() };
}

export function writeWeights(h: Host, text: string): void {
  writeFileSync(join(h.home, ".jig", "weights.local.yaml"), text);
}

/** One tick's ranking over the pickups, as the tick runs it, with or without the opt-in; `over` replaces the plan's parts. */
export function tick(
  h: Host,
  enforce: boolean,
  over: Partial<RepoReport> = {},
): RepoReport {
  const r = report({
    path: h.repo,
    slug: SLUG,
    actions: [
      { ...pickup("PR #7"), stage: "rearm" },
      ...PICKUPS.map(([k]) => pickup(k)),
    ],
    ...over,
  });
  const prepared = preparePriorities(r, {
    slug: SLUG,
    path: h.repo,
    defaultBranch: "main",
    scope: SLUG,
    pickups: PICKUPS.map(([k, l]) => wanted(k, l)),
    unplaced: [],
    trackerComplete: true,
    nowMs: NOW,
    env: { JIG_HOME: join(h.home, ".jig") },
    stateRoot: h.state,
    enforce,
  });
  if (prepared === null) throw new Error(JSON.stringify(r.priorities));
  rankPriorities([prepared], NOW, true, enforce);
  return r;
}

export function part(r: RepoReport): PrioritiesReport {
  const p = r.priorities;
  if (p === undefined || "failed" in p)
    throw new Error(`no priorities part: ${JSON.stringify(p)}`);
  return p;
}

export const targets = (r: RepoReport) => r.actions.map((a) => a.target);

export function classesOf(
  items: SnapshotItem[],
  records: ReturnType<typeof input>["records"],
): Record<string, ItemClass> {
  const out: Record<string, ItemClass> = {};
  for (const c of classify(items, records, null))
    out[c.item.key] = {
      lane: c.lane,
      objective: c.placement?.objective ?? null,
      owners: c.owners as Record<string, string>,
    };
  return out;
}
