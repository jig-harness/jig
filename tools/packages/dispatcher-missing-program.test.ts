// The generated unit: its text, and in a real systemd user manager what it does
// when the installed program is missing and when the dispatcher crashes.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { hostUnit } from "../../packages/dispatcher/src/host/unit.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "jig-missing-")));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const program = join(directory, "main.js");
const starts = join(directory, "starts");
const name = `jig-unit-test-${crypto.randomUUID()}.service`;

const install = () =>
  writeFileSync(program, `echo "$$" >> '${starts}'\nexec sleep 300\n`);

/** The process of one start, the first being 1, once it wrote its number. */
const startOf = (count: number) =>
  eventually(`start ${count}`, () => {
    if (!existsSync(starts)) return undefined;
    const lines = readFileSync(starts, "utf8").split("\n").slice(0, -1);
    const pid = Number(lines[count - 1]);
    return pid > 1 && pid;
  });

function systemctl(...args: string[]) {
  const ran = Bun.spawnSync(["systemctl", "--user", ...args]);
  expectSpawnExit(ran, 0, `systemctl ${args[0]}`);
  return ran.stdout.toString().trim();
}
const property = (key: string) => systemctl("show", "-p", key, "--value", name);

/** Install the unit as `unit` prints it, with shorter waits, and start it. */
function startUnit() {
  const units = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "user");
  const file = join(units, name);
  const dropIn = join(units, `${name}.d`);
  return startGuardedUnit(
    name,
    { directory, installedUnitFiles: [file, dropIn] },
    (dependencies) => {
      mkdirSync(dropIn, { recursive: true });
      const lines = ["[Unit]", ...dependencies, "[Service]"];
      lines.push(...fixtureUnitLimits, "RestartSec=2100ms", "");
      writeFileSync(join(dropIn, "test.conf"), lines.join("\n"));
      const command = ["/bin/sh", program];
      const signInFile = "/dev/null";
      writeFileSync(
        file,
        hostUnit({ command, program, signInFile, waitSeconds: 2 }),
      );
      systemctl("daemon-reload");
      systemctl("start", name);
    },
  );
}

test("the unit starts exactly the command it is given", () => {
  const unit = hostUnit({
    command: ["/opt/a b/bun", 'x"y', "50%", "$HOME", "a\\b"],
    program: "/opt/a b/main.js",
    signInFile: "/home/a b/50%/agent.env",
  });
  expect(unit).toContain("EnvironmentFile=-/home/a b/50%%/agent.env\n");
  expect(unit).toContain(
    '"/opt/a b/main.js" "60" "/opt/a b/bun" "x\\"y" "50%%" "$$HOME" "a\\\\b"\n',
  );
});

test.skipIf(!hasUserManager)(
  "a missing program ends the unit as failed, and every crash starts it again",
  async () => {
    using _owner = startUnit();
    try {
      await eventually(
        "the failed unit",
        () => property("ActiveState") === "failed",
      );
      expect(property("ExecMainStatus")).toBe("66");
      // A restart would come after 2.1 s.
      await Bun.sleep(3_000);
      expect(property("ActiveState")).toBe("failed");
      expect(property("NRestarts")).toBe("0");

      // An operator needs no `reset-failed`.
      install();
      systemctl("start", name);
      for (let crash = 1; crash <= 10; crash++) {
        const pid = await startOf(crash);
        expect(property("MainPID")).toBe(String(pid));
        process.kill(pid, "SIGKILL");
      }

      // An update takes the program away for less than the wait.
      const last = await startOf(11);
      rmSync(program);
      process.kill(last, "SIGKILL");
      await eventually(
        "a start that waits",
        () => property("NRestarts") === "11",
      );
      install();
      await startOf(12);
      expect(property("NRestarts")).toBe("11");
    } finally {
      Bun.spawnSync(["systemctl", "--user", "stop", name]);
      Bun.spawnSync(["systemctl", "--user", "reset-failed", name]);
    }
  },
  90_000,
);
