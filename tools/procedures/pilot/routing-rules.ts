/**
 * Whether the routing code installed here may stand in for the one a past
 * commit held. A selection is reconstructed by running this repository's own
 * functions over the commit's catalog and files, so it is that commit's
 * selection only while the rules are the same. They are compared by digest.
 * An edition that differs counts as the same only when it is listed in
 * `ALIKE`, with the reason someone found by reading the difference. Any
 * other difference leaves the selection unknown.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import type { FileContent } from "../history.ts";
import { sha256 } from "../canonical.ts";
import type { History } from "../history.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const RESOLVER = "plugin/skills/change-areas/scripts/lib";
const CATALOG_LIB = "plugin/shared/change-areas";

/** The files that decide which tests a change selects, and the code they import. */
export const RULE_FILES = [
  "scripts/area-validation.ts",
  "scripts/change-areas.ts",
  "scripts/test-reach.ts",
  `${CATALOG_LIB}/catalog.ts`,
  `${RESOLVER}/emit.ts`,
  `${CATALOG_LIB}/resolve.ts`,
  "plugin/shared/glob.ts",
  "lib/bounded-shell.ts",
  "lib/cli.ts",
  "lib/files.ts",
  "lib/findings.ts",
  "lib/record.ts",
  "lib/tree-root.ts",
  "modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts",
  "plugin/shared/dropped.ts",
  "plugin/shared/errors.ts",
  "plugin/shared/forge-logins.ts",
  "plugin/shared/guarded-git-spawn.ts",
  "plugin/shared/guards.ts",
  "plugin/shared/json-out.ts",
  "plugin/shared/log.ts",
  "plugin/shared/outcome.ts",
  "plugin/shared/time.ts",
  "plugin/shared/yaml.ts",
  `${RESOLVER}/check.ts`,
] as const;

/** One edition of a rule file that selects as the other ones listed for its path do. */
export interface Edition {
  path: (typeof RULE_FILES)[number];
  /** The SHA-256 of its bytes. */
  sha256: string;
  /** How it differs from the others, and why that decides no selection. */
  why: string;
}

/** The editions known to select alike. A file edited since then is not here, and has to be read before it is added. */
export const ALIKE: readonly Edition[] = [
  {
    path: `${CATALOG_LIB}/catalog.ts`,
    sha256: "96626f8db63779ecb4e6661583ddfc69b977118e1752bbdff018194e62ae4507",
    why: "knows no `parallel` field on a generator, which only its runner reads",
  },
  {
    path: `${CATALOG_LIB}/catalog.ts`,
    sha256: "2ac1e543e25c7ed82b2f3f8c614c65101a85f7bf8fca3986d27730acc951ab63",
    why: "accepts `parallel` on a generator, and no selection reads it",
  },
  {
    path: `${RESOLVER}/emit.ts`,
    sha256: "d9fc5fd9cb33f28034b8a025f5a344406f5b24543b3f3781bc2d23a23022d23f",
    why: "prints a resolution indented, with the areas that are not affected",
  },
  {
    path: `${RESOLVER}/emit.ts`,
    sha256: "94894f659234cdd5ba321038150e7d6e47d44775701fcf43692efa9f49609792",
    why: "prints a resolution on one line, with the affected areas alone",
  },
];

/** The most bytes of one rule file that are read. */
const MOST_RULE_BYTES = 1024 * 1024;

/** Whether the editions `then` and `now` of `path` select alike. */
function selectAlike(
  path: Edition["path"],
  then: string,
  now: string,
  alike: readonly Edition[],
): boolean {
  const listed = (digest: string) =>
    alike.some((one) => one.path === path && one.sha256 === digest);
  return then === now || (listed(then) && listed(now));
}

/** Why the installed edition of a rule file cannot stand in for the head's. */
interface Fault {
  what: string;
  /** What kept the file from being read; null when it was read. */
  failure: Failure | null;
}

function absentWhy(failure: Failure | undefined): string {
  if (failure?.code === "not-found") return "is missing";
  return `is unreadable: ${failure?.reason ?? "no file was read"}`;
}

function unreadFault(
  path: Edition["path"],
  failure: Failure | undefined,
): Fault {
  if (failure?.code === "too-large")
    return { what: `${path} is too large`, failure: null };
  return { what: `${path} ${absentWhy(failure)}`, failure: failure ?? null };
}

/** How the edition of `path` at the head, read as `file`, keeps the installed one from standing in for it; null when it does not. */
function ruleFault(
  path: Edition["path"],
  file: FileContent | undefined,
  alike: readonly Edition[],
): Fault | null {
  if (file === undefined) return unreadFault(path, undefined);
  if (!file.ok) return unreadFault(path, file.failure);
  const now = sha256(readFileSync(join(ROOT, path)));
  if (selectAlike(path, sha256(file.value), now, alike)) return null;
  return { what: `${path} differs`, failure: null };
}

/** The failures the rule files make; null when none does. */
function faulted(faults: Fault[]): Outcome<null, "other-rules"> {
  const [first, ...more] = faults;
  if (first === undefined) return ok(null);
  const others = more.length === 0 ? "" : `, and ${more.length} more`;
  return failed(
    "other-rules",
    `the routing rules at the head are not the installed ones: ${first.what}${others}`,
    faults.find(({ failure }) => failure !== null)?.failure ?? undefined,
  );
}

/** Nothing when the installed routing code selects as the head's does, or which rule files say it may not. */
export async function sameRules(
  history: History,
  alike: readonly Edition[] = ALIKE,
): Promise<Outcome<null, "other-rules">> {
  const read = await history.readFiles("head", RULE_FILES, {
    each: MOST_RULE_BYTES,
    together: MOST_RULE_BYTES * RULE_FILES.length,
  });
  if (!read.ok) {
    // A tree that holds a name it cannot read is read one file at a time,
    // since only the routing rules decide whether that name can change them.
    const faults: Fault[] = [];
    for (const path of RULE_FILES) {
      const file = await history.readFile("head", path, MOST_RULE_BYTES);
      const content: FileContent = file.ok
        ? file.value.truncated
          ? failed("too-large", "the file is too large")
          : ok(file.value.bytes)
        : file;
      const fault = ruleFault(path, content, alike);
      if (fault !== null) faults.push(fault);
    }
    return faulted(faults);
  }
  return faulted(
    RULE_FILES.flatMap((path) => {
      const fault = ruleFault(path, read.value.get(path), alike);
      return fault === null ? [] : [fault];
    }),
  );
}
