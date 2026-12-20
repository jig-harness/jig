import { expect, test } from "bun:test";
import * as sharedCli from "../../../plugin/shared/cli.ts";
import * as sharedProc from "../../../plugin/shared/proc.ts";
import * as driveCli from "../../../plugin/shared/drive/cli.ts";
import * as driveProc from "../../../plugin/shared/drive/proc.ts";

test("drive CLI and process wrappers reuse the shared primitives", () => {
  expect(driveCli.isDigits).toBe(sharedCli.isDigits);
  expect(driveCli.shellQuote).toBe(sharedCli.shellQuote);
  expect(driveCli.readStdinAll).toBe(sharedCli.readStdinAll);
  expect(driveCli.sleep).toBe(sharedCli.sleep);
  expect(driveProc.ghCallTimeoutSeconds).toBe(sharedProc.ghCallTimeoutSeconds);
  expect(driveProc.tsArgv).toBe(sharedProc.tsArgv);
});
