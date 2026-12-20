// Scope: a skill's script as `jig skill` runs it, with the publication guard
// (`OP-ID-11`) reading the strict fake GitHub in place of the public one. The
// checkout is proven unmanaged first, as at the launch of a run; with
// `JIG_TEST_BECOMES_MANAGED` set it is managed from then on, before the script
// does anything; `JIG_TEST_MANAGED_AFTER` lets that many publications through
// first.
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
import { Defect } from "../../../plugin/shared/outcome.ts";

const estate = new Estate();
estate.repository("widgets", 1002);
estate.nodes = (ids) =>
  ids.map(() => ({
    __typename: "Issue",
    repository: { nameWithOwner: "acme/app" },
  }));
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
const becomeManaged = (): void => {
  seed(registry, trees.slice(2), registry.refs.get("refs/heads/main") ?? null);
};
if (process.env.JIG_TEST_BECOMES_MANAGED !== undefined) becomeManaged();
const { JIG_TEST_MANAGED_AFTER: after } = process.env;
let asked = 0;

guardPublications((publication) => {
  if (after !== undefined && asked === Number(after)) becomeManaged();
  asked += 1;
  // The fake GitHub has one owner, so a report about Jig itself is proven as
  // one to its repository.
  return guard({
    ...publication,
    repositories: publication.repositories.map((name) =>
      name === "jig-harness/jig" ? "acme/app" : name,
    ),
  });
});
const call = await scriptCall(process.argv.slice(2));
if (!call.ok) throw new Defect(call.reason);
process.exitCode = await runScript(call.value);
