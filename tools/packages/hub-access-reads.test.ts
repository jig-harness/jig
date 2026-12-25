// Scope: a viewer's access has parts that never add up, so the Hub's readers
// ask `core/viewer/access.ts` and never read the lists of an access themselves.
import { expect, test } from "bun:test";
import { Glob } from "bun";

const ROOT = "packages/hub/src";

/** Files that may read an access's lists, and why that is right there. */
const ALLOWED: Readonly<Record<string, string>> = {
  "adapters/viewer/host-capacity.ts": "narrowed by fleetAccess first",
  "adapters/viewer/recovered-directory.ts": "makes the parts",
  "core/chat/bridge-validate.ts": "the grant of a chat bridge, without parts",
  "core/viewer/access.ts": "the helpers themselves",
  "core/viewer/authority.ts": "cuts each part, and a grant without parts",
  "core/viewer/group-access.ts": "the settings of one group",
  "core/viewer/tokens.ts": "a new token's lists, checked part by part",
  "storage/merge-publisher.ts": "the grant of a publisher host",
  "storage/standing-merge.ts": "the person's own terms: no group may merge",
  "storage/viewers.ts": "stores the person's own terms",
  "viewer/cache-use.ts": "narrowed by wholeFleetAccess first",
  "viewer/health-use.ts": "narrowed by wholeFleetAccess first",
  "viewer/operations.ts": "tells the viewer's own page what it may ask for",
  "viewer/rollout-status.ts": "states of hosts, and of no repository",
};

const LISTS = "(?:repositories|visibleHostIds|fleetScope)";
/** What the Hub's code calls a person's access, alone or at a name's end. */
const HOLDER =
  "(?:\\w+\\??\\.)*(?:access|viewer|grant|held|own|\\w+(?:Access|Viewer|Grant))";
const TYPES = "(?:\\w*ViewerAccess|HeldAccess|LiveViewerGrant|Reach)";

const DIRECT = [
  new RegExp(`\\b${HOLDER}\\??\\.${LISTS}\\b`),
  new RegExp(`\\{[^{}]*\\b${LISTS}\\b[^{}]*\\}\\s*=\\s*${HOLDER}\\b(?![.(])`),
  new RegExp(`\\{[^{}]*\\b${LISTS}\\b[^{}]*\\}:\\s*(?:Pick<\\s*)?${TYPES}\\b`),
];
const readsLists = (source: string) =>
  DIRECT.some((read) =>
    read.test(source.replaceAll(/^\s*(?:\/?\*|\/\/).*$/gm, "")),
  );

async function readers() {
  const found = new Set<string>();
  for await (const name of new Glob("**/*.ts").scan(ROOT))
    if (
      !name.includes("__tests__") &&
      !name.endsWith(".test.ts") &&
      readsLists(await Bun.file(`${ROOT}/${name}`).text())
    )
      found.add(name);
  return [...found].sort();
}

test("only the listed files read the lists of an access themselves", async () => {
  expect(await readers()).toEqual(Object.keys(ALLOWED).sort());
});

test("the guard sees each direct read", () => {
  for (const read of [
    "access.repositories.includes(repoId)",
    "request.access.visibleHostIds",
    'viewer.fleetScope === "all"',
    "caller.access?.repositories",
    "const { repositories } = grant;",
    "const { capabilities, repositories: seen } = scope.access;",
    "function sees({ repositories }: ViewerAccess) {}",
    'const sees = ({ fleetScope }: Pick<LiveViewerGrant, "fleetScope">) => 1;',
  ])
    expect([read, readsLists(read)]).toEqual([read, true]);
  for (const other of [
    "holdsOn(access, capability, repoId)",
    "const { repositories } = options;",
    "const { grantRevision } = access;",
    "source.repositories.find(isBound)",
  ])
    expect([other, readsLists(other)]).toEqual([other, false]);
});
