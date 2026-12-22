// One Hub in a process of its own that kills itself at an append to the
// recovery log: before the entry reaches the log, or after the log committed it
// and before the Hub commits its own decision. Its arguments are the database,
// the log, the point and the obligation to record.

import { strict as assert } from "node:assert";
import { recoverHubStorage } from "../../../packages/hub/src/storage/index.ts";
import { instance } from "../../design/hub-storage-fixture.ts";
import { openLocalRecoveryAnchor } from "../../packages/recovery-log/local-anchor.ts";

const [databasePath = "", logPath = "", point = "", requestId = ""] =
  process.argv.slice(2);
using anchor = openLocalRecoveryAnchor(logPath, { instanceId: "sample" });
const held = await anchor.readCoordinator("sample");
assert(held.ok, "the log has no coordinator");
const opened = await recoverHubStorage(
  { databasePath, instance },
  {
    log: {
      ...anchor,
      async append(request) {
        if (point === "before") process.kill(process.pid, "SIGKILL");
        const answer = await anchor.append(request);
        if (point === "after") process.kill(process.pid, "SIGKILL");
        return answer;
      },
    },
    coordinator: anchor,
    expectedFence: held.value,
    reason: "reconcile",
    now: () => 200,
  },
);
assert(opened.ok, "the Hub did not open");
const recorded = await opened.value.recordWorkControl({
  action: "hold",
  requestId,
  actor: "operator",
  revision: 1,
  target: "unrelated",
});
assert.fail(`the Hub outlived its append: ${JSON.stringify(recorded)}`);
