// Jig's review and drive adapter: changed paths arrive one per line on stdin.
// Validate Jig's catalog extensions, then print the shared routing projection
// with Jig's validation plan (scripts/area-validation.ts): the touched areas'
// profiles, own tests and generated-file checks, the test files the change
// reaches outside them (scripts/test-reach.ts), the whole gate set when a
// changed file no own test covers or every test run loads it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { repoFiles } from "../lib/files.ts";
import { validDocument, resolveAreas } from "./change-areas.ts";
import { jigValidation, withoutSuites } from "./area-validation.ts";
import { skippedSuites } from "./gates.ts";
import { fileReader, testReach, testStartupFiles } from "./test-reach.ts";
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
    // The same reverse-dependency walk CI's test legs use: the tests the
    // change reaches, less the suites this platform's gates leave out, and
    // whether every test run loads a changed file. Walked only when the
    // catalog alone leaves the plan short of the whole gate set.
    const reach = () => {
      const tracked = repoFiles(root);
      const read = fileReader(root);
      const present = tracked.filter((file) => existsSync(join(root, file)));
      const walked = withoutSuites(
        testReach(changed, present, read),
        skippedSuites(process.platform, {}, () => []),
      );
      // Startup detection reads every entry, a dangling link among them: a
      // preload whose target the change deleted is unreadable, and an
      // unreadable startup counts every changed file as loaded by every run.
      const startup = testStartupFiles(
        [...new Set([...tracked, ...changed])],
        read,
      );
      return {
        ...walked,
        everyRun:
          startup === undefined
            ? changed
            : [
                ...new Set([
                  ...walked.everyRun,
                  ...changed.filter((file) => startup.includes(file)),
                ]),
              ],
      };
    };
    const plan = toResolution(
      {
        changedFiles: files,
        catalog: doc,
        seed: new Set(resolution.seedAreas),
        resolved: new Set(resolution.areas),
      },
      (ctx) => jigValidation(ctx, reach),
    );
    console.log(JSON.stringify(plan));
    return 0;
  });
