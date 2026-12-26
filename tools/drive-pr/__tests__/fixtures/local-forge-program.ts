// Scope: each thing the level-1 loop's forge publishes, done once in the
// checkout it runs in, with the real publication guard (`unmanagedGuard`)
// reading the strict fake GitHub estate. `unmanaged` leaves the target
// unmanaged; `managed` makes it managed before the script does anything;
// `becomes-managed` lets the first publication (the push) through, then makes
// the repository managed, so each later publication reads it again and is
// refused before it sends anything. Prints what each answered, the
// operations GitHub was asked for and how many publications were allowed.
import { join } from "node:path";
import { ghForge } from "../../../../packages/harness/src/skills/drive-pr/lib/local/gh-forge.ts";
import { unmanagedGuard } from "../../../../packages/harness/src/local/publication.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { unshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { seed } from "../../../packages/source-bindings/github-registry.ts";
import { Estate, records, UNMANAGED } from "../../../packages/harness/github-estate.ts";

const estate = new Estate();
estate.nodes = [
  { __typename: "Issue", repository: { nameWithOwner: "acme/app" } },
];
const trees = await records(UNMANAGED, { authorityGeneration: 2 });
const registry = estate.registry(trees.slice(0, 2));
const becomeManaged = (): void =>
  seed(registry, trees.slice(2), registry.refs.get("refs/heads/main") ?? null);
const mode = process.argv[2] ?? "unmanaged";
if (mode === "managed") becomeManaged();
let allowed = 0;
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
      value: { github: estate.github(), stated: estate.stated() },
    }),
  },
  (line) => console.error(line),
);
guardPublications(async (publication) => {
  const refusal = await guard(publication);
  if (refusal === null) {
    allowed += 1;
    if (mode === "becomes-managed" && allowed === 1) becomeManaged();
  }
  return refusal;
});
const forge = await ghForge();
const answers = {
  push: await forge.push(process.cwd(), "feature", "a".repeat(40)),
  reply: await forge.replyToThread("PRRT_a", "**rejected** — it is right."),
  resolve: await forge.resolveThread("PRRT_a"),
};
console.log(
  JSON.stringify({
    answers,
    allowed,
    operations: estate.fake.operations(),
  }),
);
