// What a stop of the installed Hub waits for on its disk, and what a kill or a
// power cut in the middle of it leaves for the next start, with the recovery log
// in PostgreSQL.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { opened, stopCases } from "./hub-stop-flushes-cases.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

stopCases({
  log: "PostgreSQL",
  anchored: true,
  isSkipped: !address,
  async withLog(check) {
    await using anchor = await provisionAnchor(address ?? "");
    await withProgram(async (program) => {
      const recoveryUrlFile = join(program.cwd, "anchor");
      const recoveryOperatorUrlFile = join(program.cwd, "operator");
      writeFileSync(recoveryUrlFile, anchor.writer, { mode: 0o600 });
      writeFileSync(recoveryOperatorUrlFile, anchor.operator, { mode: 0o600 });
      await check(
        await opened(program, { recoveryUrlFile, recoveryOperatorUrlFile }),
      );
    });
  },
});
