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
import { toResolution } from "../plugin/shared/change-areas/emit.ts";

/**
 * Plans changes to the repository at `root` as it is now: the catalog, the
 * file list and each file's text are read once, however many changes are
 * planned. The result maps changed paths, one per line, to what the command
 * prints.
 */
export function validationPlanner(root: string) {
  const doc = validDocument(root);
  const texts = new Map<string, string>();
  const fromDisk = fileReader(root);
  const read = (file: string) => {
    const text = texts.get(file) ?? fromDisk(file);
    texts.set(file, text);
    return text;
  };
  let listed: { tracked: string[]; present: string[] } | undefined;
  const list = () => {
    const tracked = repoFiles(root);
    const present = tracked.filter((file) => existsSync(join(root, file)));
    return { tracked, present };
  };
  return (input: string) => {
    const files = [...new Set(input.split(/\r?\n/).filter(Boolean))];
    const changed = files.map((file) => file.replaceAll("\\", "/"));
    const resolution = resolveAreas(files, doc.areas);
    // The same reverse-dependency walk CI's test legs use: the tests the
    // change reaches, less the suites this platform's gates leave out, and
    // whether every test run loads a changed file. Walked only when the
    // catalog alone leaves the plan short of the whole gate set.
    const reach = () => {
      listed ??= list();
      const { tracked, present } = listed;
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
    return toResolution(
      {
        changedFiles: files,
        catalog: doc,
        seed: new Set(resolution.seedAreas),
        resolved: new Set(resolution.areas),
      },
      (ctx) => jigValidation(ctx, reach),
    );
  };
}

if (import.meta.main)
  cli(async () => {
    const plan = validationPlanner(process.cwd())(await Bun.stdin.text());
    console.log(JSON.stringify(plan));
    return 0;
  });
