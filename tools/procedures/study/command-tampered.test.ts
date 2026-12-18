/**
 * Study command end-to-end: tampered Git evidence detection on run, verify and prepare.
 */
import { describe, expect } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { studyCommandHarness } from "./test-command-harness.ts";
import { documented, type Prints, REFERENCE } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (tampered)");
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "is neither run nor verified when Git gives other evidence than was sealed",
    async () => {
      const file = harness.bed.study({ seed: "tampered" });
      const { study: id } = await harness.done("prepare", "--study", file);
      const asked = harness.server.requests.length;
      const { repo, heads } = harness.bed;
      const blob = repo.git("rev-parse", `${heads.right}:${REFERENCE}`);
      const object = join(
        repo.gitDir,
        "objects",
        blob.slice(0, 2),
        blob.slice(2),
      );
      const before = readFileSync(object);
      const other = documented({
        "progress_review.enabled": "`false`; another text",
      });
      rmSync(object);
      writeFileSync(
        object,
        deflateSync(`blob ${Buffer.byteLength(other)}\0${other}`),
      );
      try {
        const named = `c-${heads.right.slice(0, 16)}`;
        const ran = await harness.replay("run", "--study-id", id);
        expect(ran).toMatchObject({
          exitCode: 1,
          refusal: { code: "changed" },
        });
        expect(ran.refusal?.reason).toContain(named);
        expect(harness.server.requests).toHaveLength(asked);
        const verified = await harness.replay("verify", "--study-id", id);
        expect(verified).toMatchObject({
          exitCode: 1,
          refusal: { code: "different" },
        });
        expect((verified.out as Prints["verify"]).different).toContainEqual({
          instance: "machine-defaults",
          case: named,
          what: "the evidence is not what was sealed",
        });
        // Sealed beside the first, it would take up the first one's attempts.
        expect(await harness.replay("prepare", "--study", file)).toMatchObject({
          exitCode: 1,
          refusal: { code: "conflict", reason: expect.stringContaining(id) },
        });
      } finally {
        rmSync(object);
        writeFileSync(object, before);
      }
    },
    TIMEOUT,
  );
});
