// Scope: a viewer's access has parts that never add up, so the Hub's readers
// ask `core/viewer/access.ts` and never read the lists of an access themselves.
import { expect, test } from "bun:test";
import { Glob } from "bun";

const ROOT = "packages/hub/src";

/** Files that may read an access's lists, and why the union is right there. */
const ALLOWED: Readonly<Record<string, string>> = {
  "viewer/health-use.ts": "narrowed by wholeFleetAccess first",
  "adapters/viewer/host-capacity.ts": "narrowed by fleetAccess first",
  "viewer/rollout-status.ts": "states of hosts, and of no repository",
  "viewer/operations.ts": "tells the viewer's own page what it may ask for",
};

const direct =
  /\b(?:access|viewer)\.(?:repositories|visibleHostIds|fleetScope)\b/;

async function readers() {
  const found = new Set<string>();
  for (const folder of ["viewer", "adapters/viewer", "work", "push"])
    for await (const name of new Glob(`${folder}/**/*.ts`).scan(ROOT))
      if (
        !name.endsWith(".test.ts") &&
        direct.test(await Bun.file(`${ROOT}/${name}`).text())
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
  ])
    expect(direct.test(read)).toBe(true);
  expect(direct.test("holdsOn(access, capability, repoId)")).toBe(false);
});
