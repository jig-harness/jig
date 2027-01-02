// Scope: read the do-item route from the immutable base, without workspace setup.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_PREFIX } from "../../../../plugin/shared/config-layers.ts";
import type { HostConfig, RunnerTier } from "./config.ts";
import type { Issue } from "./issue.ts";
import { ProgramFailed, runTool } from "./process.ts";
import { homeOf } from "./harness.ts";
import { harnessInForce } from "./release-in-force.ts";
import { attemptWorkspace } from "./workspace.ts";

const ROUTE_MS = 15_000;

export async function tierOf(
  config: Pick<HostConfig, "git" | "harness" | "installation" | "repositories">,
  repo: string,
  baseSha: string,
  issue: Issue & { nativeType: string | null },
  readFields: () => Promise<Readonly<Record<string, string>>>,
  signal: AbortSignal,
): Promise<RunnerTier> {
  const clone = config.repositories[repo];
  if (!clone) return "complex";
  const root = mkdtempSync(join(tmpdir(), "jig-route-"));
  const workspace = attemptWorkspace(config.git, clone, root, []);
  try {
    const checkout = await workspace.checkout(baseSha, signal);
    const input = join(root, "issue.json");
    const harness = await harnessInForce(config);
    // Hosted admission reads the offered repository's configuration alone.
    const env = {
      ...homeOf(harness),
      ...Object.fromEntries(
        Object.keys(process.env)
          .filter((name) => name.startsWith(ENV_PREFIX))
          .map((name) => [name, ""]),
      ),
      JIG_CONSUMER_ROOT: checkout,
      JIG_OVERLAY: "",
      JIG_USER_LAYER: "off",
    };
    const run = async (issueFields?: Readonly<Record<string, string>>) => {
      writeFileSync(input, JSON.stringify({ ...issue, issueFields }), {
        mode: 0o600,
      });
      const output = await runTool(
        harness.program,
        ["skill", "--cwd", checkout, "do-item", "determine_pickup_tier", input],
        { signal, timeoutMs: ROUTE_MS, env },
      );
      const result: unknown = JSON.parse(output);
      return result && typeof result === "object" ? result : {};
    };
    let result = await run();
    if ("needsFields" in result && result.needsFields === true)
      result = await run(await readFields());
    const tier = "tier" in result ? result.tier : undefined;
    return tier === "simple" || tier === "standard" ? tier : "complex";
  } catch (error) {
    if (!(error instanceof ProgramFailed || error instanceof SyntaxError))
      throw error;
    return "complex";
  } finally {
    await workspace.remove();
  }
}
