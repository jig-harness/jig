import { join } from "node:path";
import { HubFixtureError } from "../hub-server-data.ts";

const README = join(import.meta.dirname, "../../../packages/hub/README.md");

/** What the Hub's README tells an administrator to grant on the log. */
export async function documentedGrants(): Promise<string> {
  const blocks = (await Bun.file(README).text()).matchAll(
    /```sql\n([\s\S]*?)\n```/g,
  );
  for (const [, text = ""] of blocks)
    if (text.includes("TO hub_writer")) return text;
  throw new HubFixtureError("Missing documented PostgreSQL grants");
}
