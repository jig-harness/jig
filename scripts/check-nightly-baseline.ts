// Scope: the nightly run's known-failure baseline,
// `.config/nightly-baseline.yaml` (scripts/nightly/baseline.ts). Each group
// names a platform, the issue that owns the fix as `#<number>`, and a
// reason; no test is recorded twice for one platform; every recorded file
// exists, and every recorded test can still be found in it
// (scripts/nightly/titles.ts), so an entry for a test that was renamed,
// moved or removed is caught here rather than left to excuse nothing. Exit 1
// for a finding, 2 when the baseline cannot be read.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { type BaselineEntry, readBaseline } from "./nightly/baseline.ts";
import {
  TitleIndex,
  type TitleIndexOptions,
  UnparsableSource,
} from "./nightly/titles.ts";

export const BASELINE_FILE = ".config/nightly-baseline.yaml";
const RULE = "nightly-baseline";

/** A finding for each entry whose test is gone, and why a file could not be read. */
export function goneEntries(
  root: string,
  entries: BaselineEntry[],
  options?: TitleIndexOptions,
) {
  const titles = new TitleIndex(root, options);
  const findings: Finding[] = [];
  const unparsable = new Set<string>();
  for (const { platform, file, name } of entries) {
    const path = join(root, file);
    const present = existsSync(path) && statSync(path).isFile();
    let declared: boolean;
    try {
      declared = present && titles.has(file, name);
    } catch (error) {
      if (!(error instanceof UnparsableSource)) throw error;
      unparsable.add(error.message);
      continue;
    }
    if (declared) continue;
    findings.push({
      rule: RULE,
      file: BASELINE_FILE,
      problem: present
        ? `${platform}: ${file} no longer declares ${JSON.stringify(name)}`
        : `${platform}: ${file} does not exist`,
      remedy:
        "remove the entry, or rename it to the test's current name, or give a test whose title is built from parts a literal one; a test that now passes needs no entry",
    });
  }
  return { findings, unparsable: [...unparsable] };
}

export function checkNightlyBaseline(root = "."): number {
  let raw: string;
  try {
    raw = readFileSync(join(root, BASELINE_FILE), "utf8");
  } catch (error) {
    return couldNotCheck(RULE, `${BASELINE_FILE}: ${String(error)}`);
  }
  const { entries, problems } = readBaseline(raw);
  const findings: Finding[] = problems.map(({ where, problem }) => ({
    rule: RULE,
    file: BASELINE_FILE,
    problem: `${where}: ${problem}`,
    remedy: `follow the format ${BASELINE_FILE}'s header describes`,
  }));
  const gone = goneEntries(root, entries);
  findings.push(...gone.findings);
  // A definite finding fails the check even when another entry could not be checked.
  if (findings.length) reportFindings(findings);
  const unchecked = gone.unparsable.map((why) => couldNotCheck(RULE, why));
  if (findings.length) return 1;
  if (unchecked.length) return 2;
  console.log(
    `nightly-baseline: OK — ${entries.length} recorded failure(s), each naming a test that exists`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkNightlyBaseline(process.argv[2]));
