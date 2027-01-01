// Scope: where a session keeps the key of a topic's lead. Only this machine's
// account can read the file, and only the file's name is ever printed. Each
// taking of the lead gets a new name, so an older session that still knows the
// former name cannot write by mistake.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isLeadKey, isTopicId } from "@jig/protocol/topic-calls";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { STAGING_PREFIX, writeMachineFile } from "../atomic-machine-file.ts";

export interface KeptLead {
  /** The Hub that gave the key. It is sent to no other. */
  readonly instanceId: string;
  readonly topicId: string;
  readonly term: number;
  readonly leadKey: string;
}

const NAME = /^lead-[0-9a-f]{16}$/;

const folder = (home: string): string => join(home, "topic-leads");
const fileOf = (home: string, name: string): string =>
  join(folder(home), `${name}.json`);

/** How old an unfinished write is before it counts as left over. Another
 * session of this account may be writing its own key now. */
const LEFT_OVER_MS = 10 * 60_000;

/** Removes the keys of writes that ended half-way, as when the machine stopped. */
function removeLeftOver(home: string): void {
  for (const name of readdirSync(folder(home))) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const path = join(folder(home), name);
    try {
      if (currentMs() - lstatSync(path).mtimeMs > LEFT_OVER_MS)
        rmSync(path, { recursive: true, force: true });
    } catch (error) {
      swallow(error, "it is gone, or the next write tries again");
    }
  }
}

/** Makes the folder before the Hub is asked, so that a key has its place. */
export function prepareLeads(home: string): void {
  mkdirSync(folder(home), { recursive: true, mode: 0o700 });
  chmodSync(folder(home), 0o700);
  removeLeftOver(home);
}

/** Keeps the key and gives the name to use with `--lead`. */
export function keepLead(home: string, lead: KeptLead): string {
  prepareLeads(home);
  const name = `lead-${randomBytes(8).toString("hex")}`;
  writeMachineFile(fileOf(home, name), `${JSON.stringify(lead)}\n`, 0o600);
  return name;
}

/** The kept lead, or why it cannot be used. No reason quotes the file. */
export function keptLead(home: string, name: string): KeptLead | string {
  if (!NAME.test(name)) return "--lead takes the name that Jig printed.";
  const path = fileOf(home, name);
  let value: unknown;
  try {
    if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0)
      return "Other accounts can open the file of this lead. Take the lead again with jig topic write lead.";
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return "This machine keeps no such lead. Take the lead with jig topic write lead.";
  }
  if (!isRecord(value)) return "The file of this lead is damaged.";
  const { instanceId, topicId, term, leadKey } = value;
  return typeof instanceId === "string" &&
    isTopicId(topicId) &&
    typeof term === "number" &&
    isLeadKey(leadKey)
    ? { instanceId, topicId, term, leadKey }
    : "The file of this lead is damaged.";
}
