// Scope: the dispatcher's loop as the host tests run it: the real program,
// with a launch ledger and a publisher that only write down what they were
// asked. `calls.jsonl` beside the configuration holds that.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostPorts } from "../../packages/dispatcher/src/host/attempt.ts";
import { follow } from "../../packages/dispatcher/src/host/cli.ts";
import { readHostConfig } from "../../packages/dispatcher/src/host/config.ts";

const file = process.argv[2] as string;
const calls = join(dirname(file), "calls.jsonl");
const note = (call: string, details: object) =>
  appendFileSync(calls, `${JSON.stringify({ call, ...details })}\n`);

const ledger: HostPorts["ledger"] = {
  async perform(lease, effect, handOver) {
    const { workId, attempt } = lease;
    const spent = readFileSync(calls, "utf8").split("\n");
    const name = JSON.stringify({ call: "spent", workId, attempt });
    if (spent.includes(name)) return { state: "uncertain" };
    note("reserved", { lease, effect });
    note("spent", { workId, attempt });
    const handed = await handOver();
    note("handed-over", handed);
    return { state: "applied" in handed ? "running" : "refused" };
  },
  async exited(workId, attempt, proof) {
    note("exited", { workId, attempt, proof });
  },
  async recover() {
    note("recover", {});
  },
};

await follow(readHostConfig(file), {
  ledger,
  async finish({ answer, offer, grant }) {
    note("finish", { answer, repo: offer.repo, attempt: grant.attempt });
  },
});
