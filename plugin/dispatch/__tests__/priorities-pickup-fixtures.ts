/** Pickup fixtures shared by the priorities tick tests. */
import type { QueueIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { Action, WantedItem } from "../lib/types.ts";

export function queueIssue(key: string, label: string | null): QueueIssue {
  return {
    identifier: key,
    title: `item ${key}`,
    url: null,
    priority: 3,
    type: "Feature",
    size: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    state: { id: "s1", name: "Todo", type: "unstarted" },
    assignee: { id: "u1", name: "factory-bot" },
    labels: label === null ? [] : [label],
    isEpic: false,
    hasOpenChildren: false,
    truncated: [],
    relations: [],
    parent: null,
  };
}

export function wanted(key: string, label: string | null): WantedItem {
  return {
    key,
    title: `item ${key}`,
    url: null,
    state: "Todo",
    assignee: "factory-bot",
    assignedBy: "maintainer",
    queueIssue: queueIssue(key, label),
  };
}

export function pickup(key: string): Action {
  return {
    stage: "pickup",
    target: key,
    record: "tracker",
    reason: "assigned",
    evidence: {},
  };
}

/** The tick's pickups, labelled into lanes, in the plan's order: unallocated first, so an enforced order differs from it. */
export const PICKUPS: Array<[string, string | null]> = [
  ["#1", null],
  ["#2", "peripheral-goal"],
  ["#3", "tactical-goal"],
  ["#4", "core-goal"],
  ["#5", "core-goal"],
];
