// Scope: a skill's script as `jig skill` runs it, with the publication guard
// (`OP-ID-11`) reading the strict fake GitHub in place of the public one. The
// checkout is proven unmanaged first, as at the launch of a run; with
// `JIG_TEST_BECOMES_MANAGED` set it is managed from then on, before the script
// does anything.
import { Defect } from "../../../plugin/shared/outcome.ts";
import { join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { unmanagedGuard } from "../../../packages/harness/src/local/publication.ts";
import {
  runScript,
  scriptCall,
} from "../../../packages/harness/src/skills/run.ts";
import { guardPublications } from "../../../plugin/shared/outbound/publication.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { Estate, records, UNMANAGED } from "./github-estate.ts";

const estate = new Estate();
estate.repository("widgets", 1002);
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
if (launch !== null) throw new Defect("the fixture is not unmanaged at launch");
if (process.env.JIG_TEST_BECOMES_MANAGED !== undefined)
  seed(registry, trees.slice(2), registry.refs.get("refs/heads/main") ?? null);

guardPublications(guard);
const call = await scriptCall(process.argv.slice(2));
if (!call.ok) throw new Defect(call.reason);
process.exitCode = await runScript(call.value);
