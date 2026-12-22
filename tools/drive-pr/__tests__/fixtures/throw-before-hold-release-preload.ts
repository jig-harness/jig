import { mock } from "bun:test";
import { fileURLToPath } from "node:url";

mock.module(
  fileURLToPath(
    new URL(
      "../../../../packages/harness/src/skills/drive-pr/lib/run-drive-status.ts",
      import.meta.url,
    ),
  ),
  () => ({
    runDriveStatus() {
      throw new Error("unexpected driver failure before convergence");
    },
  }),
);
