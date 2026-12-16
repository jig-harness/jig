/**
 * Scratch repositories for the tests of the CI test selection procedure. Each
 * holds this repository's own routing code as it is installed, a small
 * change-area catalog, a workflow written the way Jig's is, and a change.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { CaseInput } from "../contract.ts";
import { type History, openHistory } from "../history.ts";
import type { EvidenceReader, ReaderResult } from "../readers.ts";
import { REPOSITORY } from "../test-host.ts";
import {
  type Comparison,
  type ScratchRepo,
  scratchRepo,
} from "../test-repo.ts";
import { RULE_FILES } from "./routing-rules.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

export const CATALOG = ".config/change-areas.yaml";
export const WORKFLOW = ".github/workflows/gates.yml";

/** One area of the scratch catalog, with what its test leaves out filled in. */
const area = (title: string, paths: string[], rest: string[]): string =>
  [
    `    title: ${title}`,
    "    category: tooling",
    `    paths: ${JSON.stringify(paths)}`,
    "    workspace: []",
    "    deployTier: none",
    ...rest.map((line) => `    ${line}`),
  ].join("\n");

const own = (dir: string, more = ""): string =>
  `validation: {profile: area, ownTests: "bun run test ./${dir}/"${more}}`;

/**
 * Orders and billing own their tests, the browser suite runs in a job of its
 * own, every release file runs everything on purpose, and what only the broad
 * `services` area holds has no test owner.
 */
export const CATALOG_TEXT = `profiles:
  docs: {localChecks: [quick], verificationChecks: [quick]}
  area: {localChecks: [quick], verificationChecks: [quick, slow]}
  deep: {localChecks: [everything], verificationChecks: [everything]}
areas:
  orders:
${area("Orders", ["services/orders/**"], ["impliedBy: []", own("services/orders")])}
  billing:
${area("Billing", ["services/billing/**"], ["impliedBy: [orders]", own("services/billing")])}
  browser:
${area("Browser", ["browser/**"], ["impliedBy: []", own("browser", ", separateSuite: true")])}
  services:
${area("Services", ["services/**"], ["impliedBy: []", "validation: {profile: area}"])}
  release:
${area("Release", ["release/**"], ["impliedBy: []", "validation: {profile: deep}"])}
  toolchain:
${area("Toolchain", ["*.toml", "scripts/**", "plugin/**", ".config/**", ".github/**"], ["impliedBy: []", own("scripts")])}
  docs:
${area("Docs", ["docs/**", "*.md"], ["impliedBy: []", "validation: {profile: docs}"])}
`;

const ORDINARY =
  "!contains(github.event.pull_request.labels.*.name, 'ci:hold') && !(github.event.label.name && github.event.label.name != 'ci:hold')";

export const WORKFLOW_TEXT = `name: gates
on:
  pull_request:
    types: [opened, synchronize, labeled]
  push:
    branches: [main]
jobs:
  areas:
    name: change areas
    if: \${{ ${ORDINARY} }}
    outputs:
      areas: \${{ steps.resolve.outputs.areas }}
      matrix: \${{ steps.resolve.outputs.matrix }}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - id: resolve
        env:
          EVENT: \${{ github.event_name }}
        run: |
          if [ "$EVENT" = pull_request ]; then
            bun scripts/change-areas.ts --base HEAD^1
          else
            bun scripts/change-areas.ts --all
          fi
  gate-set:
    name: gates (linux, \${{ matrix.part }}\${{ matrix.shard && format(' {0}', matrix.shard) || '' }})
    needs: areas
    if: \${{ ${ORDINARY} }}
    strategy:
      matrix: \${{ fromJSON(needs.areas.outputs.matrix) }}
    steps:
      - uses: actions/checkout@v7
      - name: Run gate set
        env:
          JIG_GATES_PART: \${{ matrix.part }}
          JIG_GATES_TEST_SHARD: \${{ matrix.shard }}
          JIG_GATES_TEST_PATHS: \${{ matrix.paths }}
          JIG_GATES_SKIP_SEPARATE_SUITES: "1"
        run: bun run gates
  browser-suite:
    name: browser suite (linux, \${{ matrix.shard }}/2)
    needs: areas
    if: \${{ contains(needs.areas.outputs.areas, '"browser"') && ${ORDINARY} }}
    strategy:
      matrix:
        shard: [1, 2]
    steps:
      - uses: actions/checkout@v7
      - run: bun run test --shard=\${{ matrix.shard }}/2 ./browser/
  gates:
    needs: [areas, gate-set, browser-suite]
    if: \${{ !cancelled() }}
    steps:
      - run: echo done
`;

const FILES: Record<string, string> = {
  [CATALOG]: CATALOG_TEXT,
  [WORKFLOW]: WORKFLOW_TEXT,
  "bunfig.toml": '[test]\npreload = ["./scripts/preload.ts"]\n',
  "scripts/test.ts": "export {};\n",
  "scripts/preload.ts": "export {};\n",
  "scripts/preload.test.ts": "export {};\n",
  "services/orders/main.ts": "export const orders = 1;\n",
  "services/orders/main.test.ts": 'import "./main.ts";\n',
  "services/billing/bill.ts": "export const bill = 1;\n",
  "services/billing/bill.test.ts": 'import "./bill.ts";\n',
  "services/ledger/book.ts": "export const book = 1;\n",
  "browser/page.ts": "export const page = 1;\n",
  "browser/page.test.ts": 'import "./page.ts";\n',
  "release/version.json": "{}\n",
  "docs/guide.md": "# Guide\n",
};

/** A scratch repository before its change: the installed routing code and the files above, with `files` over them. */
export function routedRepo(files: Record<string, string> = {}): ScratchRepo {
  const repo = scratchRepo();
  for (const path of RULE_FILES)
    repo.write(path, readFileSync(join(ROOT, path), "utf8"));
  for (const [path, text] of Object.entries({ ...FILES, ...files }))
    repo.write(path, text);
  return repo;
}

/** The change `edit` makes to a routed repository: new text by path, or null for a file removed. */
export function routedChange(
  edit: Record<string, string | null> | ((repo: ScratchRepo) => void),
  files: Record<string, string> = {},
): Comparison {
  const repo = routedRepo(files);
  const base = repo.commit("before");
  if (typeof edit === "function") edit(repo);
  else
    for (const [path, text] of Object.entries(edit))
      if (text === null) repo.remove(path);
      else repo.write(path, text);
  return { repo, base, head: repo.commit("after") };
}

/** The case a reader is asked about. */
export const caseInput = ({
  base,
  head,
}: Pick<Comparison, "base" | "head">): CaseInput => ({
  study: "pilot",
  instance: "service-tests",
  case: "T",
  repository: REPOSITORY,
  base,
  head,
  scope: "repository",
  observedAt: "2026-12-16T00:00:00.000Z",
  required: ["test_ownership"],
});

/** Open `change` for `use`, and close it again. */
export async function withHistory<T>(
  { repo, base, head }: Comparison,
  use: (history: History) => Promise<T>,
): Promise<T> {
  const opened = await openHistory({
    gitDir: repo.gitDir,
    repository: REPOSITORY,
    base,
    head,
  });
  if (!opened.ok) throw new Defect(opened.failure.reason);
  try {
    return await use(opened.value);
  } finally {
    opened.value.close();
  }
}

/** What `reader` makes of `change`. */
export const readChange = (
  reader: EvidenceReader,
  change: Comparison,
): Promise<ReaderResult> =>
  withHistory(change, (history) => reader.read(history, caseInput(change)));

/** The facts of a reading that must have some. */
export function factsOf(result: ReaderResult): unknown {
  if (result.coverage === "unavailable") throw new Defect(result.gap);
  return result.facts;
}
