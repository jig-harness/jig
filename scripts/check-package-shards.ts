// Scope: verify `.github/workflows/gates.yml` shards the `packages` job across
// every PostgreSQL test file under `tools/packages/` (new files included) and
// requires every shard in `gates`. Runs in `gates (linux, checks)` on every
// pull request regardless of change-area selection.
import { cli } from "../lib/cli.ts";
import { checkPackageShards as checkShards } from "../tools/packages/ci-shards.ts";

export function checkPackageShards(root = "."): number {
  return checkShards(root, "package-shards");
}

if (import.meta.main) cli(() => checkPackageShards(process.argv[2]));
