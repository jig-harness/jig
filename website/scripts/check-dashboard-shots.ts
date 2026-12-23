import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";
import capture from "../public/dashboard/capture.json";
import { dashboardViews } from "../src/lib/dashboard-views.ts";

const byFilename = (first: string, second: string) =>
  first.localeCompare(second, "en");
const devices = ["desktop", "phone"] as const;
const folder = join(import.meta.dirname, "../public/dashboard");
const expected = new Map(
  dashboardViews.flatMap(({ id }) =>
    devices.flatMap((device) =>
      ["light", "dark"].map(
        (theme) => [`${id}-${device}-${theme}.webp`, device] as const,
      ),
    ),
  ),
);

function validDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

function validSize(device: (typeof devices)[number]) {
  const size = capture.devices[device];
  return (
    size &&
    [size.width, size.height, size.scale].every(
      (value) => Number.isFinite(value) && value > 0,
    )
  );
}

// cwebp writes a single lossy VP8 frame for these opaque screenshots.
function matchesSize(
  file: Buffer,
  { width, height, scale }: typeof capture.devices.desktop,
) {
  return (
    file.length >= 30 &&
    file.toString("ascii", 0, 4) === "RIFF" &&
    file.readUInt32LE(4) + 8 === file.length &&
    file.toString("ascii", 8, 16) === "WEBPVP8 " &&
    (file.readUInt16LE(26) & 0x3fff) === width * scale &&
    (file.readUInt16LE(28) & 0x3fff) === height * scale
  );
}

const digest = (file: Uint8Array) =>
  createHash("sha256").update(file).digest("hex");

cli(async () => {
  const files = (await readdir(folder))
    .filter((file) => file.endsWith(".webp"))
    .sort(byFilename);
  const recorded = Object.keys(capture.captures ?? {}).sort(byFilename);
  const names = [...expected.keys()].sort(byFilename).join("\n");
  if (
    names !== files.join("\n") ||
    names !== recorded.join("\n") ||
    !validDate(capture.captureDate) ||
    !devices.every(validSize) ||
    !/^[0-9a-f]{40}$/.test(capture.appRevision)
  ) {
    console.error(
      "Dashboard pictures or capture metadata are missing. Run bun website/scripts/dashboard-shots.ts.",
    );
    return 1;
  }
  const sample = Bun.file(
    join(import.meta.dirname, "../src/lib/dashboard-sample.ts"),
  );
  if (capture.sampleDigest !== digest(await sample.bytes())) {
    console.error(
      "The dashboard sample changed. Run bun website/scripts/dashboard-shots.ts.",
    );
    return 1;
  }
  for (const [name, device] of expected) {
    const file = Buffer.from(await Bun.file(join(folder, name)).bytes());
    const hash = capture.captures[name as keyof typeof capture.captures];
    if (!matchesSize(file, capture.devices[device]) || digest(file) !== hash) {
      console.error(
        `${name} differs from its capture. Run bun website/scripts/dashboard-shots.ts.`,
      );
      return 1;
    }
  }
  return 0;
});
