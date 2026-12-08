import { afterEach, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

const secret = "opaque-followup-credential-value";
const diagnosticCredential = "d".repeat(4091);
const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0))
    rmSync(path, { recursive: true, force: true });
});

type Target = "checkout" | "ancestry";

function diagnosticReason(
  target: Target,
  stderr: string,
  exit: number,
  environment: Record<string, string> = {},
): string {
  const bin = mkdtempSync(join(tmpdir(), `${target}-bin-`));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(git, `#!/usr/bin/env sh\n${stderr}\nexit ${exit}\n`);
  chmodSync(git, 0o755);
  const program =
    target === "checkout"
      ? `import { followupCheckout } from ${JSON.stringify(new URL("../lib/runtime/followup-checkout.ts", import.meta.url).href)};
const result = await followupCheckout(${JSON.stringify(bin)}, { pr: 42, headOid: "${"a".repeat(40)}" }, 5000);
if (result.ok) process.exit(2);
process.stdout.write(result.failure.reason);`
      : `import { branchTargets } from ${JSON.stringify(new URL("../lib/runtime/branch-targets.ts", import.meta.url).href)};
const result = await branchTargets("branch", { keys: null, pullRequests: [{ number: 42, head: "branch", merged: { headOid: "${"a".repeat(40)}" } }] }, ${JSON.stringify(bin)});
process.stdout.write(result.unverifiableReason ?? "");`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      ...environment,
    },
  });
  expectSpawnExit(child, 0);
  return child.stdout.toString();
}

it("redacts ambient environment values from checkout and ancestry diagnostics", async () => {
  for (const [target, exit] of [
    ["checkout", 1],
    ["ancestry", 2],
  ] as const) {
    const reason = diagnosticReason(
      target,
      'echo "$FOLLOWUP_TEST_SECRET" >&2',
      exit,
      { FOLLOWUP_TEST_SECRET: secret },
    );
    expect(reason).not.toContain(secret);
    expect(reason).toContain("[omitted]");
  }
});

it("redacts an ambient value before the checkout diagnostic tail cuts it", async () => {
  const reason = diagnosticReason(
    "checkout",
    `printf '%s%*s\\n' "$FOLLOWUP_TEST_SECRET" 4090 '' >&2`,
    1,
    { FOLLOWUP_TEST_SECRET: secret },
  );
  expect(reason).not.toContain(secret);
  expect(reason).not.toContain(secret.slice(-5));
  expect(reason).toContain("[omitted]");
});

it("redacts credential-shaped values before checkout and ancestry diagnostic tails cut them", async () => {
  for (const [target, exit] of [
    ["checkout", 1],
    ["ancestry", 2],
  ] as const) {
    const reason = diagnosticReason(
      target,
      `printf '%*s token=%s\\n' 4090 '' ${JSON.stringify(diagnosticCredential)} >&2`,
      exit,
    );
    expect(reason).not.toContain(diagnosticCredential);
    expect(reason).not.toContain(diagnosticCredential.slice(-5));
    expect(reason).toContain("[redacted]");
  }
});
