#!/usr/bin/env bash
# Run from the repository root. Resolve Bun here so the repository pin follows us.
set -euo pipefail
trial=design/hub-stack/observability
bun=$(bun -e 'console.log(process.execPath)')
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/project" "$scratch/bundle"
cp "$trial/templates/main.ts" plugin/shared/outcome.ts "$scratch/project/"
(
  cd "$scratch/project"
  echo '{"private":true,"dependencies":{"@logtape/logtape":"2.4.2","@types/bun":"1.4.4"}}' > package.json
  "$bun" install --ignore-scripts --minimum-release-age=259200
  "$bun" check --module=preserve --target=esnext --strict --skipLibCheck --allowImportingTsExtensions main.ts
  "$bun" build main.ts --target=bun --outdir=../bundle
  echo '{"name":"hub-log-trial","type":"module"}' > ../bundle/package.json
)
"$bun" check tools/design/verify-hub-stack.ts
"$bun" tools/design/verify-hub-stack.ts --observability "$scratch/bundle"

# Optional replay against the specific package verifier used in the study.
if [[ ${1:-} == --package-check ]]; then
  if ! git cat-file -e 'e8b9fdecb762eaff8fbad3193c1157512c7eac4c^{commit}'; then
    echo "The package comparison needs study revision e8b9fdecb762eaff8fbad3193c1157512c7eac4c locally." >&2
    exit 2
  fi
  git archive e8b9fdecb762eaff8fbad3193c1157512c7eac4c \
    tools/packages/{artifact-check,deny-network,exit-status}.ts \
    lib/{files,record}.ts plugin/shared/{guards,outcome}.ts | tar -x -C "$scratch"
  cd "$scratch"
  "$bun" -e '
    import assert from "node:assert/strict";
    import {artifactProblems,installAndRun} from "./tools/packages/artifact-check.ts";
    assert.deepEqual(artifactProblems("bundle"), []);
    const run = installAndRun("bundle", process.cwd());
    assert.deepEqual(run.problems, []);
    assert.deepEqual(JSON.parse(run.stdout), {done: true});
    console.log("Explicit context passed the package checks.");
  '
  # Force a real import so tree shaking cannot erase the negative control.
  echo 'import { AsyncLocalStorage } from "node:async_hooks"; new AsyncLocalStorage();' >> project/main.ts
  "$bun" build project/main.ts --target=bun --outdir=bundle
  "$bun" -e '
    import assert from "node:assert/strict";
    import {artifactProblems} from "./tools/packages/artifact-check.ts";
    assert(artifactProblems("bundle").some(problem => problem.includes("async_hooks")));
    console.log("The package check rejected node:async_hooks.");
  '
fi
