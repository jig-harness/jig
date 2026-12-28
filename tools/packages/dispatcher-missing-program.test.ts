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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { CLAUDE_SIGN_IN } from "../../packages/dispatcher/src/host/runners.ts";
import { hostUnit } from "../../packages/dispatcher/src/host/unit.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "jig-missing-")));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const program = join(directory, "main.js");
const runtime = join(directory, "sh");
const errors = join(directory, "errors");
const waits = join(directory, "waits");
const starts = join(directory, "starts");
const name = `jig-unit-test-${crypto.randomUUID()}.service`;

const install = () =>
  writeFileSync(program, `echo "$$" >> '${starts}'\nexec sleep 300\n`);

/** Wait until the unit wrote `text`. */
const said = (text: string) =>
  eventually(
    text,
    () => existsSync(errors) && readFileSync(errors, "utf8").includes(text),
  );
const failed = () =>
  eventually("the failed unit", () => property("ActiveState") === "failed");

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

const units = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "user");
const unitFile = join(units, name);
const dropIn = join(units, `${name}.d`);

/** Install the unit as `unit` prints it, with a wait of `waitSeconds`. */
function installUnit(waitSeconds: number) {
  const command = [runtime, program];
  const signInFile = join(directory, "agent.env");
  writeFileSync(
    unitFile,
    hostUnit({ command, program, signInFile, waitSeconds }),
  );
  systemctl("daemon-reload");
}

function startUnit() {
  return startGuardedUnit(
    name,
    { directory, installedUnitFiles: [unitFile, dropIn] },
    (dependencies) => {
      mkdirSync(dropIn, { recursive: true });
      // The `sleep` of the unit notes the sign-in that it can read.
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "sleep"),
        `#!/bin/sh\necho "sign-in: $${CLAUDE_SIGN_IN}" >> '${waits}'\nexec /bin/sleep "$@"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(directory, "agent.env"),
        `${CLAUDE_SIGN_IN}=a-sign-in\n`,
      );
      const lines = ["[Unit]", ...dependencies, "[Service]"];
      lines.push(...fixtureUnitLimits, "RestartSec=100ms");
      lines.push(`Environment="PATH=${bin}:/usr/bin:/bin"`);
      lines.push(`StandardError=append:${errors}`, "");
      writeFileSync(join(dropIn, "test.conf"), lines.join("\n"));
      installUnit(1);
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
      await failed();
      expect(property("ExecMainStatus")).toBe("66");
      // A restart would come after 0.1 s.
      await Bun.sleep(1_000);
      expect(property("ActiveState")).toBe("failed");
      expect(property("NRestarts")).toBe("0");
      await said(`${runtime} is not there, so`);
      expect(readFileSync(waits, "utf8")).toBe("sign-in: \n");

      symlinkSync("/bin/sh", runtime);
      systemctl("start", name);
      await said(`${program} is not there, so`);
      await failed();

      // An operator needs no `reset-failed`, and no start limit of the host
      // ends the restarts.
      install();
      systemctl("start", name);
      for (let crash = 1; crash <= 10; crash++) {
        const pid = await startOf(crash);
        expect(property("MainPID")).toBe(String(pid));
        process.kill(pid, "SIGKILL");
      }

      // An update takes the program away for less than the wait.
      const last = await startOf(11);
      installUnit(60);
      rmSync(program);
      process.kill(last, "SIGKILL");
      await said(`${program} is not there. Waiting 60 seconds`);
      install();
      const updated = await startOf(12);
      expect(property("NRestarts")).toBe("11");
      // The dispatcher itself still gets the sign-in.
      expect(readFileSync(`/proc/${updated}/environ`, "utf8")).toContain(
        `${CLAUDE_SIGN_IN}=a-sign-in`,
      );
    } finally {
      Bun.spawnSync(["systemctl", "--user", "stop", name]);
      Bun.spawnSync(["systemctl", "--user", "reset-failed", name]);
    }
  },
  90_000,
);
