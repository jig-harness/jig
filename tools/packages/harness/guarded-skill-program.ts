// Scope: a skill's script as `jig skill` runs it, with the publication guard
// (`OP-ID-11`) reading the strict fake GitHub in place of the public one. The
// checkout is proven unmanaged first, as at the launch of a run; with
// `JIG_TEST_BECOMES_MANAGED` set it is managed from then on, before the script
// does anything; with `JIG_TEST_MANAGED_AFTER` it lets that many publications
// through first; with `JIG_TEST_MANAGES_WHEN_FILE` naming a path it becomes
// managed from the first proof made after that file exists, so a fixture can
// change authority while a process runs. With `JIG_TEST_OPERATOR_SAYS` the
// owner keeps no registry, and the operator says so (`none`) or says nothing of
// the owner once the run is launched (`nothing`). A script the script starts runs
// through this program too (`JIG_TEST_SKILL_PROGRAM`).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { unmanagedGuard } from "../../../packages/harness/src/local/publication.ts";
import {
  runScript,
  scriptCall,
} from "../../../packages/harness/src/skills/run.ts";
import { unmanagedRecordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { guardPublications } from "../../../plugin/shared/outbound/publication.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { Estate, records, said, UNMANAGED } from "./github-estate.ts";

process.env.JIG_TEST_SKILL_PROGRAM = import.meta.path;

const estate = new Estate();
estate.repository("widgets", 1002);
estate.nodes = (ids) =>
  ids.map(() => ({
    __typename: "Issue",
    repository: { nameWithOwner: "acme/app" },
  }));
const trees = (await records(UNMANAGED, { authorityGeneration: 2 })).map(
  (tree) => ({
    ...tree,
    "repos/1002.json": unmanagedRecordText(),
  }),
);
const says = process.env.JIG_TEST_OPERATOR_SAYS;
const registry =
  says === undefined ? estate.registry(trees.slice(0, 2)) : undefined;
const home = process.env.HOME ?? "";
const managesWhen = process.env.JIG_TEST_MANAGES_WHEN_FILE ?? "";
let launched = false;
let managed = false;
const becomeManaged = (): void => {
  if (managed) return;
  if (registry === undefined)
    throw new Defect("there is no registry to change");
  managed = true;
  seed(registry, trees.slice(2), registry.refs.get("refs/heads/main") ?? null);
};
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
    admission: () => {
      if (launched && managesWhen !== "" && existsSync(managesWhen))
        becomeManaged();
      return {
        ok: true,
        value: {
          github: estate.github(),
          stated: launched && says === "nothing" ? said({}) : estate.stated(),
        },
      };
    },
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
  throw new Defect(`the fixture is not unmanaged at launch: ${launch.reason}`);
launched = true;
if (process.env.JIG_TEST_BECOMES_MANAGED !== undefined) becomeManaged();

// `skill` is the harness's own command word, as a script's child names it.
const command = process.argv.slice(process.argv[2] === "skill" ? 3 : 2);
if (command[0] === "--cwd") {
  const [, cwd] = command.splice(0, 2);
  if (cwd === undefined) throw new Defect("--cwd requires a directory");
  process.chdir(cwd);
}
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
const call = await scriptCall(command);
if (!call.ok) throw new Defect(call.reason);
process.exitCode = await runScript(call.value);
