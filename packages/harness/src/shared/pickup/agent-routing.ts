import { isAbsolute, join } from "node:path";
import { formatField } from "../../../../../plugin/shared/config-layers.ts";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { failed, JigError, ok } from "../../../../../plugin/shared/outcome.ts";
import {
  lookup,
  type MapEntry,
  ruleMap,
} from "../../../../../plugin/shared/rule-matcher.ts";
import { type Gate, parseGates } from "./gates.ts";
import { type GuidanceEntry, parseGuidance } from "./guidance.ts";
import { doItemSection } from "../../../../../plugin/shared/pickup/overlay.ts";

/** The agent used when the consumer declares none. */
const DEFAULT_AGENT = "general-purpose";

export interface AgentRouting {
  default: string;
  integrator: string;
  catalog: Record<string, string>;
  /** `do_item.agents.codearea_areas`: label → change-area key, as the rule matcher reads the map. */
  codeareaAreas: MapEntry<string>[];
  /** `do_item.agents.labels`: label → agent. */
  labels: MapEntry<string>[];
  /** `do_item.agents.title_keywords`: title keyword → agent. */
  titleKeywords: MapEntry<string>[];
  scouts: Record<string, string[]>;
  guidance: GuidanceEntry[];
  gates: Gate[];
}

function stringMap(v: unknown, where: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) throw new Error(`${where} must be a mapping`);
  // Null-prototype: a key such as `__proto__` stays an ordinary entry.
  const out: Record<string, string> = Object.create(null);
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string" || x.trim() === "")
      throw new Error(`${where}.${formatField([k])} must be a nonempty string`);
    // Labels are matched case-insensitively.
    out[k.toLowerCase()] = x;
  }
  return out;
}

/** A rule field written as a map from a fact's value to a nonempty name, read by the rule matcher. */
function nameMap(field: string, v: unknown): MapEntry<string>[] {
  const entries = ruleMap(
    field,
    v,
    (x) =>
      typeof x === "string" && x.trim() !== ""
        ? ok(x)
        : failed("name", "must be a nonempty string"),
    field.endsWith("codearea_areas")
      ? "a label to a change-area key"
      : field.endsWith("title_keywords")
        ? "a title keyword to an agent"
        : "a label to an agent",
  );
  if (!entries.ok)
    throw new JigError("agent-routing-invalid", entries.failure.reason);
  return entries.value;
}

/** The change area `do_item.agents.codearea_areas` maps one of the item's labels to, or `undefined`. */
export function areaOfLabel(
  routing: { readonly codeareaAreas: readonly MapEntry<string>[] },
  label: string,
): string | undefined {
  return lookup(CODEAREA_AREAS, routing.codeareaAreas, { labels: [label] })[0]
    ?.result;
}

/** The agent `do_item.agents.labels` maps one of the item's labels to, or `undefined`. */
export function agentOfLabel(
  routing: AgentRouting,
  label: string,
): string | undefined {
  return lookup(AGENT_LABELS, routing.labels, { labels: [label] })[0]?.result;
}

const CODEAREA_AREAS = "do_item.agents.codearea_areas";
const AGENT_LABELS = "do_item.agents.labels";
export const TITLE_KEYWORDS = "do_item.agents.title_keywords";

/** Validate `do_item.agents` and `do_item.scouts` from a parsed overlay. */
export function parseAgentRouting(
  overlay: Record<string, unknown>,
): AgentRouting {
  const section = doItemSection(overlay) ?? {};
  if (!isRecord(section)) throw new Error("do_item must be a mapping");
  const agents = section.agents ?? {};
  if (!isRecord(agents)) throw new Error("do_item.agents must be a mapping");
  const name = (v: unknown, where: string, fallback: string): string => {
    if (v === undefined || v === null) return fallback;
    if (typeof v !== "string" || v.trim() === "")
      throw new Error(`${where} must be a nonempty string`);
    return v;
  };
  const dflt = name(agents.default, "do_item.agents.default", DEFAULT_AGENT);
  const scoutsRaw = section.scouts ?? {};
  if (!isRecord(scoutsRaw))
    throw new Error("do_item.scouts must map an agent to a list of scouts");
  const scouts: Record<string, string[]> = Object.create(null);
  for (const [agent, list] of Object.entries(scoutsRaw)) {
    if (
      !Array.isArray(list) ||
      list.some((s) => typeof s !== "string" || s.trim() === "")
    )
      throw new Error(
        `do_item.scouts.${formatField([agent])} must be a list of scout names`,
      );
    scouts[agent] = list as string[];
  }
  return {
    default: dflt,
    integrator: name(agents.integrator, "do_item.agents.integrator", dflt),
    catalog: stringMap(agents.catalog, "do_item.agents.catalog"),
    codeareaAreas: nameMap(CODEAREA_AREAS, agents.codearea_areas),
    labels: nameMap(AGENT_LABELS, agents.labels),
    titleKeywords: nameMap(TITLE_KEYWORDS, agents.title_keywords),
    scouts,
    guidance: parseGuidance(section),
    gates: parseGates(section),
  };
}

/** The catalog path the consumer declares (`drive.change_areas_catalog`), or `null`. */
export function catalogPathFromOverlay(
  overlay: Record<string, unknown>,
  root: string = consumerRoot(),
): string | null {
  const drive = overlay.drive;
  if (drive === undefined || drive === null) return null;
  if (!isRecord(drive)) throw new Error("drive must be a mapping");
  const p = drive.change_areas_catalog;
  if (p === undefined || p === null) return null;
  if (typeof p !== "string" || p.trim() === "")
    throw new Error("drive.change_areas_catalog must be a path");
  return isAbsolute(p) ? p : join(root, p);
}
