import { expect, test } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

test("reports the overlay path relative to the repository when it is inside", () => {
  const checkout = scratchRepo({
    "..config/jig.yaml": "changelog:\n  file: CHANGELOG.md\n",
  });
  try {
    const dir = realpathSync(checkout);
    const fit = (overlay: string): unknown => {
      const result = runScript("config-fit.ts", ["--offline", "--json"], dir, {
        ...cleanEnv(),
        JIG_OVERLAY: overlay,
      });
      expect(result.code).not.toBe(2);
      return JSON.parse(result.out);
    };
    expect(fit(join(dir, "..config/jig.yaml"))).toMatchObject({
      configured: true,
      file: join("..config", "jig.yaml"),
    });
    expect(fit(join("..", "jig.yaml"))).toMatchObject({
      configured: false,
      file: join(dirname(dir), "jig.yaml"),
    });
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
