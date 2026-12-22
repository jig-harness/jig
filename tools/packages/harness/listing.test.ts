// Listing a directory by raw bytes: a name that is not valid UTF-8 refuses the
// walk instead of decoding to the same text as a real entry beside it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { listDirectory } from "../../../packages/harness/src/listing.ts";

let scratch: string;

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-listing-")));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(skipsOnWindows("file-system", "the names are raw POSIX bytes"))(
  "listing a directory",
  () => {
    test("gives every name as text", () => {
      const dir = join(scratch, "plain");
      mkdirSync(dir);
      writeFileSync(join(dir, "a"), "x");
      writeFileSync(join(dir, "é"), "x");
      const listed = listDirectory(dir, "plain");
      expect(listed.ok && listed.names.sort()).toEqual(["a", "é"]);
    });

    test("refuses a name that is not valid UTF-8, beside its twin, naming the directory", () => {
      const dir = join(scratch, "twins");
      mkdirSync(dir);
      writeFileSync(join(dir, "\uFFFD"), "x");
      writeFileSync(
        Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]),
        "y",
      );
      expect(listDirectory(dir, "twins")).toEqual({
        ok: false,
        problem: "has a name in twins that is not valid UTF-8",
      });
    });

    test("names the directory and the code when it cannot be read", () => {
      expect(listDirectory(join(scratch, "absent"), "absent")).toEqual({
        ok: false,
        problem: "cannot read absent (ENOENT)",
      });
    });
  },
);
