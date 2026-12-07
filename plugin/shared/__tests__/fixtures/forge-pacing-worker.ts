import { existsSync, writeFileSync } from "node:fs";
import { claimForgeSlot } from "../../outbound/forge-pacing.ts";
import { sqliteContention } from "../../records/db.ts";
import { currentMs } from "../../time.ts";
import { systemClock } from "../../clock.ts";

const [path, owner, nowText, gate, ready] = process.argv.slice(2);
if (!path || !owner || !nowText || !gate || !ready) process.exit(2);
writeFileSync(ready, "");
const deadline = currentMs() + 10_000;
while (!existsSync(gate) && currentMs() < deadline) await systemClock.sleep(5);
if (!existsSync(gate)) process.exit(3);
let result = claimForgeSlot(owner, Number(nowText), path);
while (
  !result.ok &&
  sqliteContention(result.failure.cause) &&
  currentMs() < deadline
) {
  await systemClock.sleep(5);
  result = claimForgeSlot(owner, Number(nowText), path);
}
console.log(JSON.stringify(result));
