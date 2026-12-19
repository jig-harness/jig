export type UnallocatedPolicy =
  | "start"
  | "hold"
  | {
      types?: string[];
      labels?: string[];
      priority?: "urgent" | "high" | "medium" | "low";
    };
export interface StartPolicy {
  unallocated: UnallocatedPolicy;
  holdOtherBugs: boolean;
  objectiveBugs: boolean;
  sources: {
    unallocated: string;
    holdOtherBugs: string;
    objectiveBugs: string;
  };
}

export const DEFAULT_START_POLICY = {
  unallocated: "start",
  holdOtherBugs: false,
  objectiveBugs: false,
  sources: {
    unallocated: "default",
    holdOtherBugs: "default",
    objectiveBugs: "default",
  },
} as const satisfies StartPolicy;
