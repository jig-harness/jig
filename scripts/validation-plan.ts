// Jig's review and drive adapter: changed paths arrive one per line on stdin.
// Validate Jig's catalog extensions, then print the shared routing projection
// with Jig's validation plan (scripts/area-validation.ts): the touched areas'
// profiles, own tests and generated-file checks, the whole gate set when a
// changed file no own test covers or every test run loads it.
import { cli } from "../lib/cli.ts";
import { repoFiles } from "../lib/files.ts";
import { validDocument, resolveAreas } from "./change-areas.ts";
import { jigValidation } from "./area-validation.ts";
import { fileReader, testStartupFiles } from "./test-reach.ts";
import { toResolution } from "../plugin/skills/change-areas/scripts/lib/emit.ts";

if (import.meta.main)
  cli(async () => {
    const root = process.cwd();
    const files = [
      ...new Set((await Bun.stdin.text()).split(/\r?\n/).filter(Boolean)),
    ];
    const changed = files.map((file) => file.replaceAll("\\", "/"));
    const doc = validDocument(root);
    const resolution = resolveAreas(files, doc.areas);
    // A changed file every test run loads deepens the plan to the deepest
    // profile: no narrower selection of tests can stand in for it.
    const startup = testStartupFiles(
      [...new Set([...repoFiles(root), ...changed])],
      fileReader(root),
    );
    const everyRun =
      startup === undefined || changed.some((file) => startup.includes(file));
    const plan = toResolution(
      {
        changedFiles: files,
        catalog: doc,
        seed: new Set(resolution.seedAreas),
        resolved: new Set(resolution.areas),
      },
      (ctx) => jigValidation(ctx, everyRun),
    );
    console.log(JSON.stringify(plan));
    return 0;
  });
