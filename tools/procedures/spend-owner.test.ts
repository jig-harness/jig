/** Whose attempt it is, when the start time of its process is read late. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../lib/test-helpers/fake-program.ts";
import { currentAuthority } from "./grants.ts";
import { INSTANCE, type TestHost, testHost } from "./test-host.ts";

let host: TestHost;
beforeEach(() => {
  host = testHost();
});
afterEach(() => host.cleanup());

test.skipIf(process.platform === "win32")(
  "an attempt stays its process's own once its unread start time settles",
  () => {
    const read = currentAuthority(host.request, host.sources);
    if (!read.ok) throw new Error(read.failure.reason);
    const bin = join(host.store, "..", "flaky-ps");
    mkdirSync(bin);
    const readable = join(bin, "readable");
    writeFakeProgram(
      join(bin, "ps"),
      `#!/bin/sh\n[ -e ${JSON.stringify(readable)} ] || exit 2\nexec ${JSON.stringify(Bun.which("ps") ?? "/bin/ps")} "$@"\n`,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
import { ownIdentity } from ${JSON.stringify(join(import.meta.dir, "../../plugin/shared/liveness.ts"))};
import { beginCheck, closeReservations, mayStillEnd, openAttempts } from ${JSON.stringify(join(import.meta.dir, "spend.ts"))};
const opened = openAttempts(${JSON.stringify(host.store)});
if (!opened.ok || ownIdentity().start !== "") process.exit(3);
const store = opened.value;
const begun = beginCheck(store, ${JSON.stringify({ study: "pilot", instance: INSTANCE, case: "T" })}, "${"a".repeat(64)}", ${JSON.stringify(read.value.limits)});
if (!begun.ok) process.exit(4);
store.db.run("UPDATE attempt SET held = 1");
await Bun.write(${JSON.stringify(readable)}, "1");
while (ownIdentity().start === "") await Bun.sleep(20);
console.log(JSON.stringify({ mayEnd: mayStillEnd(store, begun.value, true), left: closeReservations(store) }));
`,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20000,
      },
    );
    expectSpawnExit(child, 0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      mayEnd: false,
      left: 1,
    });
  },
  30000,
);
