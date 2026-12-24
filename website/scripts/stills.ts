// The four pictures of the live dashboard: their names and sizes, and the
// check that they are the ones dashboard-stills.ts took from today's sample
// team. Run as a script, it reports what is out of date.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";

export const themes = ["dark", "light"] as const;
export type Screen = "desktop" | "phone";
/** The size of the frame's own page, and the pixels for each of its points. */
export const STILLS = {
  desktop: { width: 1060, height: 720, scale: 1.5 },
  phone: { width: 390, height: 820, scale: 2 },
} as const;
export const MANIFEST = "stills.json";
export const stillsDir = join(import.meta.dirname, "../public/dashboard");
const TAKE = "Run bun website/scripts/dashboard-stills.ts.";

export interface StillsRecord {
  readonly taken: string;
  /** A digest of the sample team the pictures show. */
  readonly sample: string;
  readonly stills: Readonly<Record<string, string>>;
}

export const stillName = (screen: Screen, theme: (typeof themes)[number]) =>
  `${screen}-${theme}.webp`;

export const digest = (file: Uint8Array | string) =>
  createHash("sha256").update(file).digest("hex");

export const sampleDigest = () =>
  digest(readFileSync(join(import.meta.dirname, "../src/demo/team.ts")));

/** cwebp writes one lossy VP8 frame for a picture without transparency. */
function sizeOf(file: Buffer): string {
  if (file.toString("ascii", 8, 16) !== "WEBPVP8 ") return "not a still";
  const side = (at: number) => file.readUInt16LE(at) & 0x3fff;
  return `${side(26)}x${side(28)}`;
}

/** What is wrong with the pictures in a folder, a line each. */
export function stillProblems(
  { sample, stills }: StillsRecord,
  folder = stillsDir,
): string[] {
  const wanted = (["desktop", "phone"] as const).flatMap((screen) =>
    themes.map((theme) => ({ screen, name: stillName(screen, theme) })),
  );
  const names = wanted.map(({ name }) => name);
  const there = readdirSync(folder).filter((name) => name.endsWith(".webp"));
  if (there.length !== names.length || !names.every((n) => there.includes(n)))
    return [`public/dashboard holds other pictures than ${names.join(", ")}`];
  const problems = wanted.flatMap(({ screen, name }) => {
    const file = readFileSync(join(folder, name));
    const { width, height, scale } = STILLS[screen];
    const right =
      stills[name] === digest(file) &&
      sizeOf(file) === `${width * scale}x${height * scale}`;
    return right ? [] : [`${name} is not the picture that was taken`];
  });
  return sample === sampleDigest()
    ? problems
    : [...problems, "the sample team changed since the pictures were taken"];
}

if (import.meta.main)
  cli(async () => {
    const problems = stillProblems(
      await Bun.file(join(stillsDir, MANIFEST)).json(),
    );
    for (const problem of problems) console.error(`${problem}. ${TAKE}`);
    return problems.length ? 1 : 0;
  });
