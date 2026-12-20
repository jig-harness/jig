// Scope: a skill's script as `jig skill` runs it, with the publication guard
// (`OP-ID-11`) reading the strict fake GitHub in place of the public one. The
// checkout is proven unmanaged first, as at the launch of a run; with
// `JIG_TEST_BECOMES_MANAGED` set it is managed from then on, before the script
// does anything. A script the script starts runs through this program too
// (`JIG_TEST_SKILL_PROGRAM`).
import { join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { unmanagedGuard } from "../../../packages/harness/src/local/publication.ts";
import { runSkill } from "../../../packages/harness/src/skills/command.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { Estate, records, UNMANAGED } from "./github-estate.ts";

process.env.JIG_TEST_SKILL_PROGRAM = import.meta.path;

const estate = new Estate();
estate.nodes = [
  { __typename: "Issue", repository: { nameWithOwner: "acme/app" } },
];
const trees = await records(UNMANAGED, { authorityGeneration: 2 });
const registry = estate.registry(trees.slice(0, 2));
const home = process.env.HOME ?? "";
const guard = unmanagedGuard(
  {
    place: {
      recordPath: join(home, "none"),
      caller: { cwd: process.cwd(), uid: undefined },
      running: { platform: "none", executable: "none" },
    },
    env: { HOME: home, JIG_HOME: join(home, ".jig"), PATH: process.env.PATH },
    installed: () => ({
      ok: true,
      value: {
        record: { programs: { git: unshimmedGit() ?? "git" } },
      } as never,
    }),
    admission: () => ({
      ok: true,
      value: { github: estate.github(), registries: [] },
    }),
  },
  (line) => console.error(line),
);
const launch = await guard({
  system: "github",
  act: "the launch",
  repositories: ["acme/app"],
  nodes: [],
});
if (launch !== null)
  throw new Error(`the fixture is not unmanaged at launch: ${launch}`);
if (process.env.JIG_TEST_BECOMES_MANAGED !== undefined)
  seed(registry, trees.slice(2), registry.refs.get("refs/heads/main") ?? null);

// `skill` is the harness's own command word, as a script's child names it.
process.exitCode = await runSkill(process.argv.slice(3), () => guard);
