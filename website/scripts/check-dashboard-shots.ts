import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";
import capture from "../public/dashboard/capture.json";
import { dashboardViews } from "../src/lib/dashboard-views.ts";

const folder = join(import.meta.dirname, "../public/dashboard");
const expected = dashboardViews
  .flatMap(({ id }) =>
    Object.keys(capture.devices).flatMap((device) =>
      ["light", "dark"].map((theme) => `${id}-${device}-${theme}.webp`),
    ),
  )
  .sort();

cli(async () => {
  const actual = (await readdir(folder))
    .filter((file) => file.endsWith(".webp"))
    .sort();
  if (
    expected.join("\n") !== actual.join("\n") ||
    !/^\d{4}-\d{2}-\d{2}$/.test(capture.captureDate)
  ) {
    console.error(
      "Dashboard pictures or their date are missing. Run bun website/scripts/dashboard-shots.ts.",
    );
    return 1;
  }
  for (const name of expected) {
    const header = new TextDecoder().decode(
      await Bun.file(join(folder, name)).slice(0, 12).arrayBuffer(),
    );
    if (!header.startsWith("RIFF") || !header.endsWith("WEBP")) {
      console.error(
        `${name} is not a WebP capture. Run bun website/scripts/dashboard-shots.ts.`,
      );
      return 1;
    }
  }
  return 0;
});
