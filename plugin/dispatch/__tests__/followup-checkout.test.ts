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

it("redacts ambient environment values from failed checkout diagnostics", async () => {
  const bin = mkdtempSync(join(tmpdir(), "followup-checkout-bin-"));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/usr/bin/env sh\necho "$FOLLOWUP_TEST_SECRET" >&2\nexit 1\n`,
  );
  chmodSync(git, 0o755);
  const module = new URL("../lib/runtime/followup-checkout.ts", import.meta.url)
    .href;
  const program = `import { followupCheckout } from ${JSON.stringify(module)};
const result = await followupCheckout(${JSON.stringify(bin)}, { pr: 42, headOid: "${"a".repeat(40)}" }, 5000);
if (result.ok) process.exit(2);
process.stdout.write(result.failure.reason);`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FOLLOWUP_TEST_SECRET: secret,
    },
  });
  expectSpawnExit(child, 0);
  const reason = child.stdout.toString();
  expect(reason).not.toContain(secret);
  expect(reason).toContain("[omitted]");
});

it("redacts an ambient value before the retained stderr tail cuts it", async () => {
  const bin = mkdtempSync(join(tmpdir(), "followup-checkout-bin-"));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/usr/bin/env sh\nprintf '%s%*s\\n' "$FOLLOWUP_TEST_SECRET" 4090 '' >&2\nexit 1\n`,
  );
  chmodSync(git, 0o755);
  const module = new URL("../lib/runtime/followup-checkout.ts", import.meta.url)
    .href;
  const program = `import { followupCheckout } from ${JSON.stringify(module)};
const result = await followupCheckout(${JSON.stringify(bin)}, { pr: 42, headOid: "${"a".repeat(40)}" }, 5000);
if (result.ok) process.exit(2);
process.stdout.write(result.failure.reason);`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FOLLOWUP_TEST_SECRET: secret,
    },
  });
  expectSpawnExit(child, 0);
  const reason = child.stdout.toString();
  expect(reason).not.toContain(secret);
  expect(reason).not.toContain(secret.slice(-5));
  expect(reason).toContain("[omitted]");
});

it("redacts ambient environment values from failed ancestry diagnostics", () => {
  const bin = mkdtempSync(join(tmpdir(), "branch-targets-bin-"));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/usr/bin/env sh\necho "$FOLLOWUP_TEST_SECRET" >&2\nexit 2\n`,
  );
  chmodSync(git, 0o755);
  const module = new URL("../lib/runtime/branch-targets.ts", import.meta.url)
    .href;
  const program = `import { branchTargets } from ${JSON.stringify(module)};
const result = await branchTargets("branch", { keys: null, pullRequests: [{ number: 42, head: "branch", merged: { headOid: "${"a".repeat(40)}" } }] }, ${JSON.stringify(bin)});
process.stdout.write(result.unverifiableReason ?? "");`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FOLLOWUP_TEST_SECRET: secret,
    },
  });
  expectSpawnExit(child, 0);
  const reason = child.stdout.toString();
  expect(reason).not.toContain(secret);
  expect(reason).toContain("[omitted]");
});

it("redacts credential-shaped values before a checkout diagnostic tail cuts them", async () => {
  const bin = mkdtempSync(join(tmpdir(), "followup-checkout-bin-"));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/usr/bin/env sh\nprintf '%*s token=%s\\n' 4090 '' ${JSON.stringify(diagnosticCredential)} >&2\nexit 1\n`,
  );
  chmodSync(git, 0o755);
  const module = new URL("../lib/runtime/followup-checkout.ts", import.meta.url)
    .href;
  const program = `import { followupCheckout } from ${JSON.stringify(module)};
const result = await followupCheckout(${JSON.stringify(bin)}, { pr: 42, headOid: "${"a".repeat(40)}" }, 5000);
if (result.ok) process.exit(2);
process.stdout.write(result.failure.reason);`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  expectSpawnExit(child, 0);
  const reason = child.stdout.toString();
  expect(reason).not.toContain(diagnosticCredential);
  expect(reason).not.toContain(diagnosticCredential.slice(-5));
  expect(reason).toContain("[redacted]");
});

it("redacts credential-shaped values before an ancestry diagnostic tail cuts them", () => {
  const bin = mkdtempSync(join(tmpdir(), "branch-targets-bin-"));
  cleanup.push(bin);
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/usr/bin/env sh\nprintf '%*s token=%s\\n' 4090 '' ${JSON.stringify(diagnosticCredential)} >&2\nexit 2\n`,
  );
  chmodSync(git, 0o755);
  const module = new URL("../lib/runtime/branch-targets.ts", import.meta.url)
    .href;
  const program = `import { branchTargets } from ${JSON.stringify(module)};
const result = await branchTargets("branch", { keys: null, pullRequests: [{ number: 42, head: "branch", merged: { headOid: "${"a".repeat(40)}" } }] }, ${JSON.stringify(bin)});
process.stdout.write(result.unverifiableReason ?? "");`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  expectSpawnExit(child, 0);
  const reason = child.stdout.toString();
  expect(reason).not.toContain(diagnosticCredential);
  expect(reason).not.toContain(diagnosticCredential.slice(-5));
  expect(reason).toContain("[redacted]");
});
