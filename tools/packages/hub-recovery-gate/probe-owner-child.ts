// Scope: the Hub process that the probe owner's test kills. It holds a
// dependency open, leaves the probe in flight and stays under load. It notes a
// send before the send, so what it sent is known after the kill.
import { appendFileSync } from "node:fs";
import { createScriptedClock } from "../../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { ProbeSend } from "../../../packages/hub/src/core/governed-call.ts";
import { startOutbound } from "../../design/hub-storage-outbound-fixture.ts";
import { instance } from "../../design/hub-storage-fixture.ts";
import {
  ALLOWANCE,
  grantViewer,
  holdAndProbe,
  type Note,
  takeWork,
  underLoad,
} from "./probe-load.ts";
import { openLocalRecoveryAnchor } from "../recovery-log/local-anchor.ts";

const [databasePath = "", anchorPath = "", notes = "", wallMs = ""] =
  process.argv.slice(2);
const record = (note: Note) =>
  appendFileSync(notes, `${JSON.stringify(note)}\n`);

const clock = createScriptedClock({ wallMs: Number(wallMs) });
using anchor = openLocalRecoveryAnchor(anchorPath);
using hub = await startOutbound(
  { anchor, config: { databasePath, instance } },
  clock,
  { perHour: ALLOWANCE },
);
await takeWork(hub);
// The answer never comes.
const { promise: answer } = Promise.withResolvers<ProbeSend>();
await holdAndProbe(hub, clock, record, answer);
const load = underLoad(hub, record, () => false);
await grantViewer(hub, ["repository-b"]);
await load;
