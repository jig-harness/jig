import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectLogRecord } from "../../core/log-record.ts";
import { DEFECT_LOG_EVENTS } from "../defect-log.ts";

test("the operator's log keeps every phase that the Hub's program names", () => {
  const program = readFileSync(join(import.meta.dirname, "../run.ts"), "utf8");
  const phases = [...program.matchAll(/\bphase: "([^"]+)"/g)].map(
    ([, phase = ""]) => phase,
  );
  expect(phases).toContain("inbox-upkeep");
  const dropped = phases.filter(
    (phase) =>
      projectLogRecord(
        { level: "error", event: "hub.defect", fields: { phase } },
        1,
        DEFECT_LOG_EVENTS,
      ).droppedFields > 0,
  );
  expect(dropped).toEqual([]);
});
