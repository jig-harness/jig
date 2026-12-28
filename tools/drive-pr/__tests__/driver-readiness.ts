import { rename, rm } from "node:fs/promises";

export async function publishReadiness(
  marker: string,
  content: string,
  write: (path: string, content: string) => Promise<unknown> = Bun.write,
): Promise<void> {
  const temp = `${marker}.${crypto.randomUUID()}.tmp`;
  try {
    await write(temp, content);
    await rename(temp, marker);
  } finally {
    await rm(temp, { force: true });
  }
}
