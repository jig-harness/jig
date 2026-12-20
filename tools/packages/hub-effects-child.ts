// Scope: the process a test kills while it makes one effect. Its arguments are
// the host's directory, the attempt's lease, the effect and the point at which
// it kills itself, as JSON where they are not plain text.
import type { EffectHub } from "../../packages/dispatcher/src/effects/hub.ts";
import {
  destination,
  launched,
  openLedger,
  pushed,
} from "./hub-effects-fixture.ts";

const [directory = "", lease = "", effect = "", point = ""] =
  process.argv.slice(2);

const reach = (name: string) => {
  if (name === point) process.kill(process.pid, "SIGKILL");
};

const wrap = (hub: EffectHub): EffectHub =>
  Object.fromEntries(
    Object.entries(hub).map(([name, call]) => [
      name,
      async (payload: never) => {
        reach(`before ${name}`);
        const answer: unknown = await call(payload);
        reach(`after ${name}`);
        return answer;
      },
    ]),
  ) as unknown as EffectHub;

const now = () => Temporal.Now.instant().epochMilliseconds;
using ledger = openLedger(directory, "hub", now, { wrap });
const asked = JSON.parse(effect);
const outcome = await ledger.perform(JSON.parse(lease), asked, async () => {
  reach("before sending");
  destination(directory).send(asked.effectKind);
  reach("after sending");
  return { applied: asked.effectKind === "launch" ? launched : pushed };
});
console.log(JSON.stringify(outcome));
